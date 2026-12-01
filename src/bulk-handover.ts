import { randomUUID } from "node:crypto";
import type { Cardea } from "./service.ts";
import { Problem } from "./service.ts";
import { now, pending, type Intent, type State } from "./model.ts";

/** The job lives in the same transactional state row as the intent outbox. */
type Item = {
  pool: string;
  recipient: string;
  source: string;
  target: string;
  /** Matching intent ids present before this job was created. */
  prior: string[];
  intent?: string;
  recovered?: boolean;
  state: "queued" | "preparing" | "waiting" | "completed";
};
type Job = {
  id: string;
  key: string;
  spec: string;
  created: number;
  updated: number;
  state: "running" | "paused" | "completed";
  error?: string;
  items: Item[];
};
type BatchState = State & { bulkHandovers?: Job[] };
export type BulkPlan = { id: string; target: string }[];
export const MAX_BULK_ITEMS = 500;

function jobs(s: State): Job[] {
  return (s as BatchState).bulkHandovers ?? [];
}
function get(s: State, id: string): Job {
  const job = jobs(s).find((x) => x.id === id);
  if (!job) throw new Problem(404, "Bulk handover not found");
  return job;
}
function view(job: Job) {
  return {
    ...structuredClone(job),
    progress: {
      total: job.items.length,
      completed: job.items.filter((x) => x.state === "completed").length,
      waiting: job.items.filter((x) => x.state === "waiting").length,
      remaining: job.items.filter((x) => x.state !== "completed").length,
    },
  };
}
function relevant(i: Intent, item: Item) {
  return i.pool === item.pool && i.recipient === item.recipient;
}
function matching(i: Intent, item: Item) {
  return (
    relevant(i, item) &&
    i.kind === "handover" &&
    i.sponsor === item.source &&
    i.target === item.target &&
    !item.prior.includes(i.id)
  );
}
function errorText(e: unknown) {
  // Do not persist signer/transport details in operator-visible job state.
  return e instanceof Problem
    ? e.message
    : "Handover preparation failed; inspect service logs";
}

export class BulkHandover {
  constructor(readonly app: Cardea) {}

  async create(key: string, plan: BulkPlan) {
    if (key.length < 16 || key.length > 100)
      throw new Problem(400, "Idempotency key must be 16 to 100 characters");
    if (plan.length === 0 || plan.length > 20)
      throw new Problem(400, "Choose 1 to 20 configured pools");
    const sorted = [...plan].sort((a, b) => a.id.localeCompare(b.id));
    if (new Set(sorted.map((p) => p.id)).size !== sorted.length)
      throw new Problem(400, "Pool repeated in bulk handover");
    const spec = JSON.stringify(sorted);
    return this.app.store.change((s, audit) => {
      const all = jobs(s);
      const previous = all.find((j) => j.key === key);
      if (previous) {
        if (previous.spec !== spec)
          throw new Problem(
            409,
            "Idempotency key already has a different plan",
          );
        return view(previous);
      }
      if (all.some((j) => j.state !== "completed"))
        throw new Problem(
          409,
          "Finish or resolve the existing bulk handover first",
        );
      const items: Item[] = [];
      for (const choice of sorted) {
        const pool = s.pools.find((p) => p.id === choice.id);
        if (!pool) throw new Problem(404, "Pool not found");
        if (!this.app.config.sponsors.includes(choice.target))
          throw new Problem(400, "Unknown target sponsor");
        for (const r of pool.sponsorships.filter((r) => r.units > 0)) {
          if (r.sponsor === choice.target)
            throw new Problem(
              409,
              "Active sponsorship already uses target sponsor",
            );
          if (
            pool.sponsorships.filter(
              (x) => x.recipient === r.recipient && x.units > 0,
            ).length !== 1 ||
            s.intents.some((i) => i.recipient === r.recipient && pending(i))
          )
            throw new Problem(
              409,
              "Ambiguous or pending recipient; resolve before bulk handover",
            );
          items.push({
            pool: pool.id,
            recipient: r.recipient,
            source: r.sponsor,
            target: choice.target,
            prior: s.intents
              .filter(
                (i) =>
                  i.pool === pool.id &&
                  i.recipient === r.recipient &&
                  i.kind === "handover" &&
                  i.sponsor === r.sponsor &&
                  i.target === choice.target,
              )
              .map((i) => i.id),
            state: "queued",
          });
          if (items.length > MAX_BULK_ITEMS)
            throw new Problem(400, "Bulk handover exceeds 500 sponsorships");
        }
      }
      if (!items.length)
        throw new Problem(409, "No active sponsorships in selected pools");
      items.sort(
        (a, b) =>
          a.pool.localeCompare(b.pool) ||
          a.recipient.localeCompare(b.recipient),
      );
      const job: Job = {
        id: randomUUID(),
        key,
        spec,
        created: now(),
        updated: now(),
        state: "running",
        items,
      };
      (s as BatchState).bulkHandovers = [...all, job];
      audit({
        action: "bulk_handover.created",
        job: job.id,
        total: items.length,
      });
      return view(job);
    });
  }

  async status(id: string) {
    return view(get(await this.app.store.read(), id));
  }

  async list() {
    return jobs(await this.app.store.read()).map(view);
  }

  async pause(id: string) {
    return this.app.store.change((s, audit) => {
      const job = get(s, id);
      if (job.state === "completed") return view(job);
      if (job.state !== "paused") {
        job.state = "paused";
        job.updated = now();
        audit({ action: "bulk_handover.paused", job: id });
      }
      return view(job);
    });
  }

  async resume(id: string) {
    return this.app.store.change(async (s, audit) => {
      const job = get(s, id);
      if (job.state === "completed") return view(job);
      const item = job.items.find((x) => x.state !== "completed");
      if (item?.intent) {
        const intent =
          s.intents.find((i) => i.id === item.intent) ??
          (await this.app.store.archived(item.intent));
        if (!intent || !matching(intent, item))
          throw new Problem(
            409,
            "Handover intent missing; inspect before resuming",
          );
        if (["FAILED", "EXPIRED", "REJECTED"].includes(intent.state)) {
          const records = s.pools
            .find((p) => p.id === item.pool)
            ?.sponsorships.filter(
              (r) => r.recipient === item.recipient && r.units > 0,
            );
          if (
            !records ||
            records.length !== 1 ||
            records[0].sponsor !== item.source ||
            s.intents.some((i) => i.recipient === item.recipient && pending(i))
          )
            throw new Problem(
              409,
              "Recipient changed; inspect before retrying handover",
            );
          // Explicit operator resume permits a fresh attempt only after the
          // previous signed intent has a terminal, non-successful outcome.
          item.prior.push(intent.id);
          item.intent = undefined;
          item.state = "queued";
          audit({
            action: "bulk_handover.retry",
            job: id,
            previous: intent.id,
          });
        }
      }
      job.state = "running";
      job.error = undefined;
      job.updated = now();
      audit({ action: "bulk_handover.resumed", job: id });
      return view(job);
    });
  }

  /** One selected item per cycle. The worker advisory lock excludes other workers. */
  async advance() {
    return this.app.store.workerLock(async () => {
      const snapshot = await this.app.store.read();
      const job = jobs(snapshot).find((j) => j.state === "running");
      if (!job || snapshot.haltReason) return;
      const item = job.items.find((x) => x.state !== "completed");
      if (!item) return this.finish(job.id);
      const record = snapshot.pools
        .find((p) => p.id === item.pool)
        ?.sponsorships.filter(
          (r) => r.recipient === item.recipient && r.units > 0,
        );
      const matches = snapshot.intents.filter((i) => matching(i, item));
      const otherPending = snapshot.intents.some(
        (i) => relevant(i, item) && pending(i) && !matches.includes(i),
      );
      if (matches.length > 1 || otherPending || !record || record.length !== 1)
        return this.stop(
          job.id,
          "Ambiguous sponsorship or intent; inspect recipient before resuming",
        );
      if (item.state === "queued" && matches.length)
        return this.stop(
          job.id,
          "Unexpected handover intent; inspect recipient before resuming",
        );
      const intent = item.intent
        ? matches.find((i) => i.id === item.intent)
        : matches.length === 1
          ? matches[0]
          : undefined;
      if (item.intent && !intent) {
        // The hot row can have moved to the archive after a long pause.
        const archived = await this.app.store.archived(item.intent);
        if (!archived || !matching(archived, item))
          return this.stop(
            job.id,
            "Handover intent missing; inspect before resuming",
          );
        return this.observe(job.id, item, archived, record[0].sponsor, false);
      }
      if (item.state === "preparing" && !item.intent) {
        // A process may die after maintenance commits but before its id is
        // attached to the job. Even if the hot intent was later archived,
        // recover only a unique matching row from this namespace.
        const archived = await this.app.store.db.query(
          `SELECT data FROM cardea_archive
           WHERE namespace=$1 AND data->>'pool'=$2 AND data->>'recipient'=$3
             AND data->>'kind'='handover' AND data->>'sponsor'=$4
             AND data->>'target'=$5 AND NOT (id = ANY($6::text[]))
             AND (data->>'created')::bigint >= $7
           LIMIT 2`,
          [
            this.app.store.namespace,
            item.pool,
            item.recipient,
            item.source,
            item.target,
            item.prior,
            job.created,
          ],
        );
        if (archived.rows.length + matches.length > 1)
          return this.stop(
            job.id,
            "Multiple archived handover intents; inspect recipient",
          );
        if (archived.rows.length === 1) {
          const row = archived.rows[0].data as Intent;
          if (!matching(row, item))
            return this.stop(
              job.id,
              "Archived handover intent mismatch; inspect recipient",
            );
          return this.observe(job.id, item, row, record[0].sponsor, true);
        }
      }
      if (intent) {
        if (item.intent && matches.some((i) => i.id !== item.intent))
          return this.stop(
            job.id,
            "Multiple handover intents; inspect recipient",
          );
        return this.observe(
          job.id,
          item,
          intent,
          record[0].sponsor,
          !item.intent,
        );
      }
      if (record[0].sponsor !== item.source)
        return this.stop(
          job.id,
          "Sponsor changed without matching intent; inspect recipient",
        );
      if (item.state === "waiting")
        return this.stop(job.id, "Handover intent missing; inspect recipient");
      await this.app.store.change((s) => {
        const live = get(s, job.id);
        if (live.state !== "running") return;
        const current = live.items.find(
          (x) => x.pool === item.pool && x.recipient === item.recipient,
        )!;
        current.state = "preparing";
        live.updated = now();
      });
      // Recheck the operator pause immediately before entering maintenance.
      if (get(await this.app.store.read(), job.id).state !== "running") return;
      try {
        const result = await this.app.maintenance(
          item.pool,
          item.recipient,
          item.target,
          job.id,
        );
        await this.app.store.change((s, audit) => {
          const live = get(s, job.id);
          const current = live.items.find(
            (x) => x.pool === item.pool && x.recipient === item.recipient,
          )!;
          current.intent = result.id;
          current.state = "waiting";
          live.updated = now();
          audit({
            action: "bulk_handover.prepared",
            job: job.id,
            intent: result.id,
          });
        });
      } catch (e) {
        // A crash or timeout after maintenance committed is reconciled from
        // the persisted intent on the next cycle, before any new preparation.
        await this.stop(job.id, errorText(e));
      }
    });
  }

  private async observe(
    id: string,
    item: Item,
    intent: Intent,
    sponsor: string,
    recovered: boolean,
  ) {
    if (
      intent.state === "FAILED" ||
      intent.state === "EXPIRED" ||
      intent.state === "REJECTED"
    ) {
      await this.app.store.change((s) => {
        const current = get(s, id).items.find(
          (x) => x.pool === item.pool && x.recipient === item.recipient,
        )!;
        current.intent = intent.id;
        if (recovered) current.recovered = true;
      });
      return this.stop(
        id,
        `Handover intent ${intent.id} ended ${intent.state}; inspect before resuming`,
      );
    }
    if (intent.state === "CONFIRMED" && sponsor !== item.target)
      return this.stop(
        id,
        "Confirmed intent disagrees with sponsorship; inspect recipient",
      );
    if (intent.state !== "CONFIRMED" && sponsor !== item.source)
      return this.stop(
        id,
        "Sponsorship changed while intent is pending; inspect recipient",
      );
    await this.app.store.change((s, audit) => {
      const job = get(s, id);
      const current = job.items.find(
        (x) => x.pool === item.pool && x.recipient === item.recipient,
      )!;
      current.intent = intent.id;
      if (recovered) current.recovered = true;
      current.state = intent.state === "CONFIRMED" ? "completed" : "waiting";
      job.updated = now();
      if (current.state === "completed")
        audit({
          action: "bulk_handover.completed_item",
          job: id,
          intent: intent.id,
        });
    });
  }

  private async stop(id: string, message: string) {
    await this.app.store.change((s, audit) => {
      const job = get(s, id);
      job.state = "paused";
      job.error = message;
      job.updated = now();
      audit({ action: "bulk_handover.blocked", job: id, reason: message });
    });
  }

  private async finish(id: string) {
    await this.app.store.change((s, audit) => {
      const job = get(s, id);
      if (job.items.some((x) => x.state !== "completed")) return;
      job.state = "completed";
      job.updated = now();
      audit({ action: "bulk_handover.completed", job: id });
    });
  }
}

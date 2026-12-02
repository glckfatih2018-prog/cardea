import test from "node:test";
import assert from "node:assert/strict";
import { BulkHandover } from "../src/bulk-handover.ts";
import { server } from "../src/server.ts";
import { fixture } from "./helpers.ts";

async function use(
  fn: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
) {
  const f = await fixture();
  try {
    await fn(f);
  } finally {
    await f.close();
  }
}

async function sponsored(f: Awaited<ReturnType<typeof fixture>>, n: number) {
  const prepared = await f.prepare(n);
  await f.sign(prepared, n);
  await f.land();
}

test("bulk handover resumes across controller instances and completes each recipient once", () =>
  use(async (f) => {
    await sponsored(f, 0);
    await sponsored(f, 1);
    const target = f.config.sponsors[1];
    const first = new BulkHandover(f.app);
    const job = await first.create("month2-test-batch-0001", [
      { id: f.p.id, target },
    ]);
    assert.equal(job.progress.total, 2);
    assert.equal(
      (await first.create("month2-test-batch-0001", [{ id: f.p.id, target }]))
        .id,
      job.id,
    );
    await assert.rejects(() =>
      first.create("month2-test-batch-0001", [
        { id: f.p.id, target: f.p.sponsor },
      ]),
    );

    await first.advance();
    assert.equal((await first.status(job.id)).progress.waiting, 1);
    await f.land();
    const restarted = new BulkHandover(f.app);
    await restarted.advance(); // Reconcile confirmed intent.
    assert.equal((await restarted.status(job.id)).progress.completed, 1);
    await restarted.advance(); // Prepare the next, never duplicate the first.
    await f.land();
    await restarted.advance();
    await restarted.advance();
    const done = await restarted.status(job.id);
    assert.equal(done.state, "completed");
    assert.equal(done.progress.completed, 2);
    assert.equal(
      (await f.store.read()).intents.filter((i) => i.kind === "handover")
        .length,
      2,
    );
    assert(
      (await f.store.read()).pools[0].sponsorships.every(
        (r) => r.sponsor === target,
      ),
    );
    await restarted.advance();
    assert.equal(
      (await f.store.read()).intents.filter((i) => i.kind === "handover")
        .length,
      2,
    );
  }));

test("pause blocks new preparations; resume preserves immutable work", () =>
  use(async (f) => {
    await sponsored(f, 0);
    const bulk = new BulkHandover(f.app);
    const job = await bulk.create("month2-test-batch-0002", [
      { id: f.p.id, target: f.config.sponsors[1] },
    ]);
    await bulk.pause(job.id);
    await bulk.advance();
    assert.equal(
      (await f.store.read()).intents.filter((i) => i.kind === "handover")
        .length,
      0,
    );
    assert.equal((await bulk.status(job.id)).state, "paused");
    await bulk.resume(job.id);
    await bulk.advance();
    assert.equal((await bulk.status(job.id)).progress.waiting, 1);
  }));

test("pause returned during Horizon observation prevents a later bulk signature", () =>
  use(async (f) => {
    await sponsored(f, 0);
    const bulk = new BulkHandover(f.app);
    const job = await bulk.create("month2-pause-observation-0001", [
      { id: f.p.id, target: f.config.sponsors[1] },
    ]);
    const originalSnapshot = f.chain.snapshot.bind(f.chain);
    let entered!: () => void;
    let release!: () => void;
    const observing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.chain.snapshot = async () => {
      entered();
      await held;
      return originalSnapshot();
    };
    const advancing = bulk.advance();
    await observing;
    await bulk.pause(job.id);
    release();
    await advancing;
    assert.equal((await bulk.status(job.id)).state, "paused");
    assert.equal(
      (await f.store.read()).intents.filter((i) => i.kind === "handover")
        .length,
      0,
    );
  }));

test("funding guard pauses the batch without preparing an intent, then resumes", () =>
  use(async (f) => {
    await sponsored(f, 0);
    const bulk = new BulkHandover(f.app);
    const job = await bulk.create("month2-test-batch-0003", [
      { id: f.p.id, target: f.config.sponsors[1] },
    ]);
    f.chain.accounts.get(f.config.sponsors[1])!.balances[0].balance = "1";
    await bulk.advance();
    const blocked = await bulk.status(job.id);
    assert.equal(blocked.state, "paused");
    assert.match(blocked.error!, /reserve/i);
    assert.equal(
      (await f.store.read()).intents.filter((i) => i.kind === "handover")
        .length,
      0,
    );
    f.chain.accounts.get(f.config.sponsors[1])!.balances[0].balance = "100";
    await bulk.resume(job.id);
    await bulk.advance();
    assert.equal((await bulk.status(job.id)).progress.waiting, 1);
  }));

test("a prepared handover after a crash is adopted explicitly, not prepared twice", () =>
  use(async (f) => {
    await sponsored(f, 0);
    const bulk = new BulkHandover(f.app);
    const target = f.config.sponsors[1];
    const job = await bulk.create("month2-test-batch-0004", [
      { id: f.p.id, target },
    ]);
    await f.store.change((s) => {
      const state = s as typeof s & { bulkHandovers: (typeof job)[] };
      state.bulkHandovers[0].items[0].state = "preparing";
    });
    await f.app.maintenance(f.p.id, f.users[0].publicKey(), target);
    await new BulkHandover(f.app).advance();
    const recovered = await bulk.status(job.id);
    assert.equal(recovered.progress.waiting, 1);
    assert.equal(recovered.items[0].recovered, true);
    assert.equal(
      (await f.store.read()).intents.filter((i) => i.kind === "handover")
        .length,
      1,
    );
  }));

test("a confirmed intent archived during a long worker outage still completes the job", () =>
  use(async (f) => {
    await sponsored(f, 0);
    const bulk = new BulkHandover(f.app);
    const target = f.config.sponsors[1];
    const job = await bulk.create("month2-test-batch-0009", [
      { id: f.p.id, target },
    ]);
    await f.store.change((s) => {
      const state = s as typeof s & { bulkHandovers: (typeof job)[] };
      state.bulkHandovers[0].items[0].state = "preparing";
    });
    const prepared = await f.app.maintenance(
      f.p.id,
      f.users[0].publicKey(),
      target,
    );
    await f.land();
    await f.store.change((s, _audit, archive) => {
      const row = s.intents.find((i) => i.id === prepared.id)!;
      archive([row]);
      s.intents = s.intents.filter((i) => i.id !== prepared.id);
    });
    await new BulkHandover(f.app).advance();
    const recovered = await bulk.status(job.id);
    assert.equal(recovered.progress.completed, 1);
    assert.equal(recovered.items[0].recovered, true);
    await bulk.advance();
    assert.equal((await bulk.status(job.id)).state, "completed");
  }));

test("an unrelated pending intent pauses instead of skipping a recipient", () =>
  use(async (f) => {
    await sponsored(f, 0);
    const bulk = new BulkHandover(f.app);
    const job = await bulk.create("month2-test-batch-0005", [
      { id: f.p.id, target: f.config.sponsors[1] },
    ]);
    await f.store.change((s) => {
      const prior = s.intents.find((i) => i.kind === "onboard")!;
      s.intents.push({ ...prior, id: "conflicting-intent", state: "READY" });
    });
    await bulk.advance();
    assert.equal((await bulk.status(job.id)).state, "paused");
    assert.match((await bulk.status(job.id)).error!, /Ambiguous/);
    assert.equal((await bulk.status(job.id)).progress.completed, 0);
  }));

test("daily fee guard remains authoritative for every bulk item", () =>
  use(async (f) => {
    await sponsored(f, 0);
    const bulk = new BulkHandover(f.app);
    const job = await bulk.create("month2-test-batch-0006", [
      { id: f.p.id, target: f.config.sponsors[1] },
    ]);
    await f.store.change((s) => {
      s.pools[0].feeCap = "0";
    });
    await bulk.advance();
    assert.equal((await bulk.status(job.id)).state, "paused");
    assert.match((await bulk.status(job.id)).error!, /fee budget/i);
    assert.equal(
      (await f.store.read()).intents.filter((i) => i.kind === "handover")
        .length,
      0,
    );
  }));

test("operator resume retries only after a terminal unsuccessful intent", () =>
  use(async (f) => {
    await sponsored(f, 0);
    const bulk = new BulkHandover(f.app);
    const job = await bulk.create("month2-test-batch-0008", [
      { id: f.p.id, target: f.config.sponsors[1] },
    ]);
    await bulk.advance();
    const first = (await bulk.status(job.id)).items[0].intent!;
    await f.store.change((s) => {
      const row = s.intents.find((i) => i.id === first)!;
      row.state = "FAILED";
      // A ledger failure consumes the channel sequence without transferring reserve.
      f.chain.accounts.get(row.channel)!.sequence = row.sequence;
    });
    await bulk.advance();
    assert.equal((await bulk.status(job.id)).state, "paused");
    await bulk.resume(job.id);
    await bulk.advance();
    assert.equal((await bulk.status(job.id)).state, "running");
    const second = (await bulk.status(job.id)).items[0].intent;
    assert.notEqual(second, first);
    assert.equal(
      (await f.store.read()).intents.filter((i) => i.kind === "handover")
        .length,
      2,
    );
  }));

test("bulk routes require operator session, origin and CSRF", () =>
  use(async (f) => {
    await sponsored(f, 0);
    const http = await server(f.app);
    try {
      const path = "/api/admin/bulk-handovers";
      const payload = {
        key: "month2-test-batch-0007",
        pools: [{ id: f.p.id, target: f.config.sponsors[1] }],
      };
      assert.equal((await http.inject({ url: path })).statusCode, 401);
      const login = await http.inject({
        method: "POST",
        url: "/api/admin/login",
        headers: { origin: f.config.origin },
        payload: { password: "test-operator-password-long" },
      });
      assert.equal(login.statusCode, 200);
      const cookie = `${login.cookies[0].name}=${login.cookies[0].value}`;
      const csrf = login.json().csrf;
      assert.equal(
        (
          await http.inject({
            method: "POST",
            url: path,
            headers: { origin: f.config.origin, cookie },
            payload,
          })
        ).statusCode,
        403,
      );
      const headers = { origin: f.config.origin, cookie, "x-csrf-token": csrf };
      const created = await http.inject({
        method: "POST",
        url: path,
        headers,
        payload,
      });
      assert.equal(created.statusCode, 200);
      assert.equal(created.json().progress.total, 1);
      assert.equal(
        (
          await http.inject({
            url: `${path}/${created.json().id}`,
            headers: { cookie },
          })
        ).json().id,
        created.json().id,
      );
      assert.equal(
        (
          await http.inject({
            method: "POST",
            url: `${path}/${created.json().id}/pause`,
            headers,
            payload: {},
          })
        ).json().state,
        "paused",
      );
    } finally {
      await http.close();
    }
  }));

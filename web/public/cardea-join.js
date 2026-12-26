(() => {
  const origin = new URL(document.currentScript.src).origin;
  if (customElements.get("cardea-join")) return;
  class CardeaJoin extends HTMLElement {
    static observedAttributes = ["pool", "receipt", "lang"];
    connectedCallback() {
      this.render();
    }
    attributeChangedCallback() {
      if (this.isConnected) this.render();
    }
    disconnectedCallback() {
      this.abort?.abort();
    }
    async render() {
      this.abort?.abort();
      const task = (this.abort = new AbortController());
      const labels = {
        tr: [
          "Havuz yükleniyor…",
          "Havuza katıl",
          "Katılım şu anda kapalı",
          "Makbuzu doğrula",
          "Hesap rezervi",
        ],
        de: [
          "Pool wird geladen…",
          "Pool beitreten",
          "Teilnahme nicht verfügbar",
          "Beleg prüfen",
          "Kontoreserve",
        ],
        fr: [
          "Chargement…",
          "Participer",
          "Participation indisponible",
          "Vérifier le reçu",
          "Réserve du compte",
        ],
        es: [
          "Cargando…",
          "Participar",
          "Participación no disponible",
          "Verificar recibo",
          "Reserva de cuenta",
        ],
      }[(this.lang || document.documentElement.lang || "en").slice(0, 2)] ?? [
        "Loading pool…",
        "Join pool",
        "Enrollment unavailable",
        "Verify receipt",
        "Account reserve",
      ];
      this.setAttribute("aria-live", "polite");
      this.textContent = labels[0];
      const id = this.getAttribute("pool") || "";
      try {
        if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))
          throw Error();
        const response = await fetch(origin + "/api/onboarding/widget/" + id, {
          credentials: "omit",
          referrerPolicy: "no-referrer",
          signal: AbortSignal.any([task.signal, AbortSignal.timeout(12000)]),
        });
        if (!response.ok) throw Error();
        const pool = await response.json();
        if (task.signal.aborted) return;
        if (pool.id !== id || !["testnet", "mainnet"].includes(pool.network))
          throw Error();
        const el = (tag, value) => {
          const e = document.createElement(tag);
          e.textContent = value;
          return e;
        };
        const title = el("strong", pool.name);
        const info = el(
          "p",
          "Stellar " +
            pool.network +
            " · " +
            (pool.assets.join(" + ") || labels[4]),
        );
        const open = pool.availability === "open";
        const action = el(
          open ? "a" : "span",
          open ? labels[1] + " →" : labels[2],
        );
        if (open) {
          action.href = origin + "/receive/" + id + "/join";
          action.rel = "noreferrer";
          action.className = "cardea-action";
        }
        const hash = this.getAttribute("receipt") || "";
        const receipt = el("a", labels[3] + " ↗");
        receipt.href =
          origin + "/receipt" + (/^[a-f0-9]{64}$/.test(hash) ? "/" + hash : "");
        receipt.rel = "noreferrer";
        this.replaceChildren(title, info, action, el("p", ""));
        this.lastChild.append(receipt);
      } catch {
        if (!task.signal.aborted) this.textContent = labels[2];
      }
    }
  }
  customElements.define("cardea-join", CardeaJoin);
})();

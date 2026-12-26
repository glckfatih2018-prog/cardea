const picker = document.querySelector("#pool"),
  host = document.querySelector("#join");
function show() {
  const widget = document.createElement("cardea-join");
  widget.setAttribute("pool", picker.value);
  host.replaceChildren(widget);
}
async function load() {
  try {
    const resp = await fetch("/api/onboarding/directory", {
      credentials: "omit",
    });
    if (!resp.ok) throw Error();
    const list = (await resp.json()).filter((p) => p.access === "public");
    if (!list.length) {
      host.textContent = "No public pools are available.";
      return;
    }
    for (const p of list) picker.add(new Option(p.name, p.id));
    const selected = new URLSearchParams(location.search).get("pool");
    picker.value = (
      list.find((p) => p.id === selected) ||
      list.find((p) => p.availability === "open") ||
      list[0]
    ).id;
    picker.disabled = false;
    picker.onchange = show;
    show();
  } catch {
    host.textContent = "Could not load public pools. Reload to try again.";
  }
}
load();

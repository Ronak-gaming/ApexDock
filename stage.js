const el = (s) => document.querySelector(s);
async function post(path, p = {}) {
  const response = await fetch("/" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(p),
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error);
  return data;
}
let privateMode = false;
const mode = (flag) => {
  el("#mode").textContent = flag
    ? "Private hosting"
    : "Staging · PhonePe sandbox";
};
fetch("/mode")
  .then((r) => r.json())
  .then((d) => mode(d.private))
  .catch(() => {});
function options(selector, items) {
  const control = el(selector),
    value = control.value;
  control.replaceChildren(...items.map((v) => new Option(v, v)));
  if (items.includes(value)) control.value = value;
}
function filterCards() {
  for (const card of el("#orders").children)
    card.hidden =
      (!!el("#status").value && card.dataset.state !== el("#status").value) ||
      !card.textContent
        .toLowerCase()
        .includes(el("#filter").value.toLowerCase());
  el("#empty").hidden =
    !el("#orders").children.length ||
    Array.from(el("#orders").children).some((c) => !c.hidden);
}
el("#status").onchange = filterCards;
el("#reveal").onchange = () =>
  (el("#login [name=password]").type = el("#reveal").checked
    ? "text"
    : "password");
el("#reload").onclick = () => refresh().catch(() => location.reload());
let toast;
function notice(msg) {
  clearTimeout(toast);
  el("[role=alert]").textContent = msg;
  toast = setTimeout(() => (el("[role=alert]").textContent = ""), 6000);
}
el("#filter").oninput = filterCards;
async function refresh() {
  const d = await post("state");
  el("#auth").hidden = true;
  el("#panel").hidden = false;
  el("#email").textContent = d.email;
  privateMode = d.private;
  mode(d.private);
  const admin = ["super", "admin"].includes(d.role);
  el("#order").parentElement.hidden = d.private
    ? !admin
    : d.role !== "customer";
  el("#owner").hidden = !d.private;
  el("#create").hidden = !(admin && d.private);
  el("#heading").textContent = admin ? "Host overview" : "My containers";
  el("#heartbeat").textContent = d.worker
    ? "● WORKER ONLINE"
    : "○ WORKER NOT REPORTING";
  if (d.host === "fleet") {
    if (!window.fleetUI) await import("/console.js");
    window.fleetUI.mount(d, admin, post, refresh);
  }
  const temporary = d.host === "docker";
  if ((temporary || d.host === "fleet") && d.limits)
    d.plans = d.plans.filter((p) =>
      ["cpu", "ram", "disk"].every((k) => p[k] <= d.limits[k]),
    );
  el("#capacity").replaceChildren();
  if (d.limits)
    for (const [key, unit] of Object.entries({
      cpu: "vCPU",
      ram: "MiB RAM",
      disk: "GiB disk",
    })) {
      if (temporary && key === "disk") continue;
      const divisor = key === "cpu" ? 1000 : 1;
      const used = d.orders
        .filter((o) => ["assigned", "paid", "running"].includes(o.status))
        .reduce((sum, o) => sum + Number(o[key]), 0);
      const label = document.createElement("label");
      label.textContent =
        used / divisor +
        " / " +
        d.limits[key] / divisor +
        " " +
        unit +
        " allocated";
      const bar = document.createElement("progress");
      bar.max = d.limits[key];
      bar.value = used;
      label.append(bar);
      el("#capacity").append(label);
    }
  if (d.private && admin && d.host !== "panel") {
    options("#order [name=email]", d.customers);
    options(
      "[name=engine]",
      Array.from(new Set(d.choices.map((v) => v.engine))),
    );
    const images = () =>
      options(
        "[name=image]",
        d.choices
          .filter((v) => v.engine === el("[name=engine]").value)
          .map((v) => v.image),
      );
    el("[name=engine]").onchange = images;
    images();
    el("#order button").textContent = d.customers.length
      ? temporary || d.host === "fleet"
        ? "Create container"
        : "Assign container"
      : "Add a customer first";
    el("#order button").disabled = !d.customers.length || !d.plans.length;
  }
  if (d.host === "panel") {
    el("#order").parentElement.hidden = true;
    el("#heartbeat").textContent = "PANEL ONLY · PROVISIONING DISABLED";
  } else if (temporary)
    el("#heartbeat").textContent +=
      " · DOCKER · Offline network · Read-only root · /tmp resets on stop";
  else if (d.host === "remote")
    el("#heartbeat").textContent += " · REMOTE INCUS";
  else if (d.host === "dir")
    el("#heartbeat").textContent += " · DIRECTORY STORAGE";
  const counts = [
    ["Containers", d.orders.filter((o) => o.state).length],
    ["Running", d.orders.filter((o) => o.state === "running").length],
    [
      "Awaiting setup",
      d.orders.filter((o) => ["assigned", "paid"].includes(o.status)).length,
    ],
  ];
  el("#summary").replaceChildren(
    ...counts.map(([label, value]) => {
      const card = document.createElement("article");
      card.textContent = label;
      const h = document.createElement("h2");
      h.textContent = value;
      card.append(h);
      return card;
    }),
  );

  const select = el("[name=plan]"),
    old = select.value;
  select.replaceChildren(
    ...d.plans.map(
      (p) =>
        new Option(
          p.name +
            (d.private ? " · " : " · ₹" + p.paise / 100 + " / 30 days · ") +
            p.cpu / 1000 +
            " vCPU · " +
            p.ram +
            " MiB RAM · " +
            (temporary
              ? "64 MiB temporary"
              : p.disk + (d.host === "fleet" ? " GiB budget" : " GiB")),
          p.id,
        ),
    ),
  );
  if (d.plans.some((v) => v.id === old)) select.value = old;
  el("#orders").replaceChildren(
    ...d.orders.map((o) => {
      const card = document.createElement("article");
      const title = document.createElement("b"),
        details = document.createElement("p"),
        badge = document.createElement("strong");
      title.textContent = o.name + " · " + o.email;
      card.dataset.state = o.state || o.status;
      badge.textContent =
        o.retries > 0 ? "Retrying · " + o.retries : card.dataset.state;
      if (o.state === "running") badge.className = "Running";
      details.textContent = [
        o.engine,
        o.image,
        o.cpu / 1000 + " vCPU",
        o.ram + " MiB RAM",
        temporary
          ? "64 MiB temporary"
          : o.disk + (d.host === "fleet" ? " GiB budget" : " GiB"),
        d.private ? "" : "₹" + o.paise / 100,
        o.expires ? "Expires " + new Date(o.expires).toLocaleDateString() : "",
      ]
        .filter(Boolean)
        .join(" · ");
      card.append(title, badge, details);
      if (d.host === "fleet" && o.state) {
        details.textContent +=
          " · " + (d.places.find((l) => l.id === o.node)?.name || o.node);
        window.fleetUI.buttons(card, o);
      }
      if (o.operation) card.append(" · " + o.operation);
      const admin = ["super", "admin"].includes(d.role);
      if (
        d.host !== "panel" &&
        o.state &&
        o.state !== "expired" &&
        o.operation !== "pending"
      ) {
        const actions =
          o.state === "running"
            ? ["stop", "restart"]
            : o.state === "stopped"
              ? ["start"]
              : [];
        if (admin) actions.push(o.state === "suspended" ? "resume" : "suspend");
        for (const action of actions) {
          const button = document.createElement("button");
          button.textContent = action;
          button.onclick = async () => {
            if (!confirm(action + " " + o.name + "?")) return;
            button.disabled = true;
            try {
              await post("power", { id: o.id, action });
              await refresh();
            } catch (e) {
              notice(e.message);
              button.disabled = false;
            }
          };
          card.append(" ", button);
        }
      }
      return card;
    }),
  );
  if (!d.orders.length) el("#orders").textContent = "No workloads yet.";
  filterCards();
}
document.addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target,
    button = form.querySelector("button");
  button.disabled = true;
  try {
    const p = Object.fromEntries(new FormData(form));
    if (["customer", "password"].includes(form.id)) {
      await post(form.id, p);
      form.reset();
      form.parentElement.open = false;
      await refresh();
      notice(
        form.id === "customer"
          ? "Customer created. Open New container to assign a plan."
          : "Password updated.",
      );
      return;
    }
    if (form.id === "login") {
      await post("login", p);
      form.reset();
      await refresh();
    } else {
      p.months = Number(p.months);
      if (privateMode) {
        if (
          !confirm("Provision " + p.name + " for " + p.email + " on this VPS?")
        )
          return;
        await post("assign", p);
        form.reset();
        await refresh();
      } else location.assign((await post("checkout", p)).redirect);
    }
    el("[role=alert]").textContent = "";
  } catch (err) {
    notice(err.message);
  } finally {
    button.disabled =
      form.id === "order" && privateMode && !el("#owner select").value;
  }
});
el("#exit").onclick = async () => {
  await post("logout");
  location.reload();
};
refresh().catch(() => {});
setInterval(() => {
  if (!document.hidden && !el("#panel").hidden)
    refresh().catch(() => location.reload());
}, 15000);

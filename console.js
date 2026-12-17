let state,
  admin,
  post,
  refresh,
  cleanup = () => {},
  epoch = 0;
const el = (parent, tag, text = "", cls = "") => {
  const e = document.createElement(tag);
  e.textContent = text;
  e.className = cls;
  parent.append(e);
  return e;
};
const style = (href) => {
  const l = el(document.head, "link");
  l.rel = "stylesheet";
  l.href = href;
};
style("/console.css");
const dlg = el(document.body, "dialog", "", "workspace");
const title = el(dlg, "div", "", "tools"),
  heading = el(title, "h2"),
  nav = el(dlg, "nav"),
  msg = el(dlg, "p", "", "message"),
  body = el(dlg, "section");
function btn(parent, label, fn, cls = "") {
  const b = el(parent, "button", label, cls);
  b.type = "button";
  b.onclick = async () => {
    b.disabled = true;
    msg.textContent = "";
    try {
      await fn();
    } catch (e) {
      msg.textContent = e.message;
    } finally {
      b.disabled = false;
    }
  };
  return b;
}
btn(title, "Close ×", () => dlg.close());
dlg.onclose = () => {
  epoch++;
  cleanup();
  cleanup = () => {};
};
function input(parent, label, value = "", type = "text") {
  const box = el(parent, "label", label);
  const i = el(box, "input");
  i.type = type;
  if (type === "checkbox") i.checked = !!value;
  else i.value = value;
  return i;
}
const select = (parent, caption, values, value) => {
  const s = el(el(parent, "label", caption), "select");
  for (const v of values) s.add(new Option(v, v));
  s.value = value;
  return s;
};
const call = (o, action, p = {}) =>
  post("control", { action, id: o?.id, ...p });
const decode = (data) => Uint8Array.from(atob(data), (x) => x.charCodeAt(0));
const encode = (data) => {
  let s = "";
  for (let i = 0; i < data.length; i += 16384)
    s += String.fromCharCode(...data.subarray(i, i + 16384));
  return btoa(s);
};
let scripts;
function load(src) {
  return new Promise((yes, no) => {
    const s = el(document.head, "script");
    s.onload = yes;
    s.onerror = no;
    s.src = src;
  });
}
async function consoleView(o, box, seq) {
  if (o.state !== "running")
    return el(box, "p", "Start this server to connect.");
  if (!scripts) {
    style("/xterm.css");
    scripts = load("/xterm.js").then(() => load("/fit.js"));
  }
  await scripts;
  if (epoch !== seq) return;
  const bar = el(box, "div", "", "tools"),
    status = el(bar, "span", "Connecting…"),
    mount = el(box, "div", "", "pty");
  const term = new Terminal({
    cursorBlink: true,
    fontSize: 14,
    scrollback: 3000,
    theme: { background: "#080f19", foreground: "#deefff", cursor: "#44e7bf" },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(mount);
  let input = "",
    size = {},
    token,
    alive = true,
    timer;
  const observer = new ResizeObserver(() => {
    if (mount.clientWidth) {
      fit.fit();
      size = { cols: term.cols, rows: term.rows };
    }
  });
  observer.observe(mount);
  cleanup = () => {
    alive = false;
    clearTimeout(timer);
    observer.disconnect();
    term.dispose();
    if (token) call(o, "close", { token }).catch(() => {});
  };
  term.onData((data) => (input += data));
  btn(bar, "Clear", () => term.clear());
  btn(bar, "Ctrl+C", () => {
    input += "\x03";
    term.focus();
  });
  btn(bar, "Tab", () => {
    input += "\t";
    term.focus();
  });
  btn(bar, "Theme", () => {
    term.options.theme =
      term.options.theme.background === "#080f19"
        ? { background: "#eef5fa", foreground: "#0a1c36" }
        : { background: "#080f19", foreground: "#deefff" };
  });
  token = (await call(o, "open")).token;
  if (!alive) return call(o, "close", { token });
  status.textContent = "Connected · tenant";
  term.focus();
  async function tick() {
    if (!alive) return;
    const data = { token, input: input.slice(0, 16000), ...size };
    input = input.slice(16000);
    size = {};
    try {
      const r = await call(o, "io", data);
      if (!alive) return;
      if (r.data) term.write(decode(r.data));
      if (r.done) throw Error();
      timer = setTimeout(tick, 85);
    } catch {
      status.textContent = "Disconnected · reopen Console";
    }
  }
  tick();
}
async function files(o, box, path = "") {
  const at = (name) => [path, name].filter(Boolean).join("/");
  const list = await call(o, "list", { path });
  box.replaceChildren();
  const bar = el(box, "div", "", "tools");
  if (path)
    btn(bar, "↑ Parent", () =>
      files(o, box, path.split("/").slice(0, -1).join("/")),
    );
  el(bar, "b", "~ / " + path);
  btn(bar, "New folder", async () => {
    const n = prompt("Folder name");
    if (n) {
      await call(o, "mkdir", { path: at(n) });
      await files(o, box, path);
    }
  });
  const upload = input(box, "Upload file · 8 MiB maximum", "", "file");
  upload.onchange = async () => {
    try {
      const f = upload.files[0];
      if (!f) return;
      if (f.size > 8388608) throw Error("File exceeds 8 MiB");
      if (
        list.files.some((e) => e.name === f.name) &&
        !confirm("Replace " + f.name + "?")
      )
        return;
      await call(o, "upload", {
        path: at(f.name),
        data: encode(new Uint8Array(await f.arrayBuffer())),
      });
      await files(o, box, path);
    } catch (e) {
      msg.textContent = e.message;
    }
  };
  for (const f of list.files) {
    const row = el(box, "div", "", "line"),
      p = { path: at(f.name) };
    btn(row, (f.dir ? "▸ " : "↓ ") + f.name, async () => {
      if (f.dir) return files(o, box, p.path);
      const r = await call(o, "download", p);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([decode(r.data)]));
      a.download = f.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    });
    el(row, "span", f.dir ? "Folder" : f.size + " bytes");
    btn(row, "Rename", async () => {
      const n = prompt("New name", f.name);
      if (n && n !== f.name && !list.files.some((x) => x.name === n)) {
        await call(o, "rename", { ...p, new: n });
        await files(o, box, path);
      }
    });
    btn(row, "Remove", async () => {
      if (confirm("Remove " + f.name + "?")) {
        await call(o, "remove", p);
        await files(o, box, path);
      }
    });
  }
}
function graph(box, label) {
  const line = el(box, "div", "", "chart"),
    text = el(line, "b"),
    canvas = el(line, "canvas");
  canvas.width = 600;
  canvas.height = 80;
  const values = [];
  return (percent, detail) => {
    values.push(percent || 0);
    if (values.length > 60) values.shift();
    text.textContent = label + " · " + detail;
    const c = canvas.getContext("2d");
    c.clearRect(0, 0, 600, 80);
    c.fillStyle = "#31dcbb";
    values.forEach((x, i) =>
      c.fillRect(i * 10, 80 - Math.max(2, x * 0.8), 8, 80),
    );
  };
}
async function open(o, tab) {
  const seq = ++epoch;
  cleanup();
  cleanup = () => {};
  nav.replaceChildren();
  body.replaceChildren();
  msg.textContent = "";
  heading.textContent = o ? o.name : "Infrastructure";
  if (!dlg.open) dlg.showModal();
  const box = el(body, "div");
  for (const label of o
    ? [
        "Overview",
        "Console",
        "Files",
        "Network",
        "Backups",
        "Settings",
        "Activity",
      ]
    : ["Locations", ...(admin ? ["Activity"] : [])])
    btn(nav, label, () => open(o, label), label === tab ? "chosen" : "");
  const run = async (action, p = {}) => {
    msg.textContent = "Working…";
    await call(o, action, p);
    await refresh();
    dlg.close();
  };
  const confirmName = () => {
    const v = prompt("Type " + o.name + " to confirm");
    if (v !== o.name) throw Error("Cancelled");
    return v;
  };
  if (tab === "Console") return consoleView(o, box, seq);
  if (tab === "Files")
    return o.state === "running"
      ? files(o, box)
      : el(box, "p", "Start this server to browse its home directory.");
  if (tab === "Activity") {
    const r = await call(o, "activity");
    if (!r.rows.length) el(box, "p", "No recorded actions yet.");
    for (const item of r.rows)
      el(
        box,
        "div",
        new Date(item.at).toLocaleString() +
          " · " +
          item.actor +
          " · " +
          item.action +
          " · " +
          item.result +
          " · " +
          item.target,
        "line",
      );
    return;
  }
  if (tab === "Locations") {
    for (const id of admin ? state.available : state.places.map((x) => x.id)) {
      const l = state.places.find((x) => x.id === id) || {
        id,
        name: id,
        region: "Unspecified",
        address: "127.0.0.1",
      };
      const pane = el(box, "article");
      el(
        pane,
        "h3",
        l.name +
          " · " +
          state.orders.filter((x) => x.node === id).length +
          " servers",
      );
      if (!admin) {
        el(pane, "p", l.region + " · " + l.address);
        continue;
      }
      el(pane, "p", "Docker node · " + id);
      const n = input(pane, "Display name", l.name),
        region = input(pane, "Region", l.region),
        address = input(pane, "Connection address", l.address);
      btn(
        pane,
        "Check connection & save",
        () =>
          run("place", {
            id,
            name: n.value,
            region: region.value,
            address: address.value,
          }),
        "chosen",
      );
    }
    return;
  }
  if (tab === "Settings") {
    const n = input(box, "Server name", o.name),
      days = admin && input(box, "Extend by days", 0, "number");
    btn(box, "Save settings", () =>
      run("settings", { name: n.value, days: admin ? +days.value : 0 }),
    );
    if (admin) {
      const cpu = input(box, "CPU · millicores", o.cpu, "number"),
        ram = input(box, "Memory · MiB", o.ram, "number");
      btn(box, "Apply resource limits", () =>
        run("resize", { cpu: +cpu.value, ram: +ram.value }),
      );
      el(
        box,
        "p",
        "Stop before reinstalling or deleting. Remove backups before deletion. Reinstallation keeps the v5 home volume and starts the server. Deletion removes the server and its volumes.",
      );
      const os = select(
        box,
        "Linux image",
        state.choices.map((c) => c.image),
        o.image,
      );
      btn(box, "Reinstall OS", () =>
        run("reinstall", { image: os.value, confirm: confirmName() }),
      ).disabled = o.state !== "stopped";
      btn(
        box,
        "Delete server",
        () => run("delete", { confirm: confirmName() }),
        "danger",
      ).disabled = !["expired", "suspended", "stopped"].includes(o.state);
    }
    return;
  }
  if (tab === "Backups") {
    el(
      box,
      "p",
      "Home volume only · 3 archives · 128 MiB compressed each. Stop first for a consistent copy or restore. Restore replaces the home volume and starts the server.",
    );
    const desc = input(box, "Description");
    btn(box, "Create backup", () => run("backup", { description: desc.value }));
    for (const b of (await call(o, "archives")).rows) {
      const row = el(box, "div", "", "line");
      el(
        row,
        "span",
        b.description +
          " · " +
          new Date(b.created).toLocaleString() +
          " · " +
          b.bytes +
          " B",
      );
      btn(row, "Restore", () =>
        run("restore", { archive: b.id, confirm: confirmName() }),
      ).disabled = o.state !== "stopped";
      btn(
        row,
        "Delete",
        () =>
          confirm("Delete this backup?") && run("forget", { archive: b.id }),
      );
    }
    return;
  }
  const info = await call(o, "overview");
  if (seq !== epoch) return;
  if (info.legacy)
    el(
      box,
      "p",
      "Legacy server · copy anything needed from /tmp before stopping. Ask an administrator to stop and reinstall to enable persistent storage and files.",
      "message",
    );
  if (tab === "Network") {
    const s = info.settings;
    el(box, "h3", info.ip || "No active address");
    for (const [port, entries] of Object.entries(info.bindings || {}))
      for (const binding of entries || []) {
        const addr =
          binding.HostIp === "0.0.0.0"
            ? state.places.find((x) => x.id === o.node)?.address
            : binding.HostIp;
        el(
          box,
          "p",
          port === "2222/tcp"
            ? "ssh -p " + binding.HostPort + " tenant@" + addr
            : addr + ":" + binding.HostPort + " → " + port,
        );
      }
    if (!admin) return;
    el(
      box,
      "p",
      "Stop first. Applying these settings recreates and starts the server. Public bindings expose ports on all host interfaces. Blank SSH key disables SSH.",
    );
    const online = input(
        box,
        "Enable dedicated bridge and outbound traffic",
        s.online,
        "checkbox",
      ),
      pub = input(box, "Publish on all host interfaces", s.public, "checkbox");
    const key = input(box, "SSH Ed25519 public key", s.key || ""),
      ssh = input(
        box,
        "SSH host port · 0 for auto",
        s.ports?.find((x) => x.guest === 2222)?.host || 0,
        "number",
      );
    const ports = input(
      box,
      "TCP guest:host pairs · e.g. 8080:22001,3000:0",
      (s.ports || [])
        .filter((x) => x.guest !== 2222)
        .map((x) => x.guest + ":" + x.host)
        .join(","),
    );
    el(
      box,
      "p",
      "Choose 22000–22999 or 0 for Docker automatic assignment. Guest ports start at 1024. Port 2222 is reserved for SSH.",
    );
    btn(
      box,
      "Apply network",
      () =>
        run("network", {
          online: online.checked,
          public: pub.checked,
          key: key.value.trim().split(/\s+/).slice(0, 2).join(" "),
          ssh: +ssh.value,
          ports: ports.value.trim()
            ? ports.value.split(",").map((v) => {
                const [guest, host] = v.split(":").map(Number);
                return { guest, host };
              })
            : [],
          confirm: confirmName(),
        }),
      "chosen",
    ).disabled = o.state !== "stopped";
    return;
  }
  el(box, "h3", o.image + " · " + o.cpu / 1000 + " vCPU · " + o.ram + " MiB");
  el(
    box,
    "p",
    state.places.find((x) => x.id === o.node)?.name +
      " · " +
      (info.live ? "Running" : "Stopped") +
      " · " +
      (info.ip || "No active address"),
  );
  if (!info.legacy)
    el(
      box,
      "p",
      "Persistent home · /home/tenant. Disk budgets are accounting limits only. The system image is read-only.",
    );
  if (!info.live) return;
  const cpu = graph(box, "CPU"),
    mem = graph(box, "RAM"),
    io = el(box, "p");
  let timer;
  cleanup = () => clearTimeout(timer);
  async function update(r) {
    if (epoch !== seq) return;
    const s = r.stats;
    cpu((parseFloat(s.CPUPerc) * 1000) / o.cpu, s.CPUPerc);
    mem(parseFloat(s.MemPerc), s.MemUsage);
    io.textContent = "Network " + s.NetIO + " · Disk I/O " + s.BlockIO;
    timer = setTimeout(
      () =>
        call(o, "overview")
          .then(update)
          .catch(() => {
            io.textContent = "Metrics unavailable";
          }),
      3000,
    );
  }
  update(info);
}
window.fleetUI = {
  mount(d, a, send, reload) {
    state = d;
    admin = a;
    post = send;
    refresh = reload;
    const bar = document.querySelector("#fleet");
    bar.replaceChildren();
    bar.className = "tools";
    btn(bar, "Locations", () => open(null, "Locations"));
    if (a) btn(bar, "Activity", () => open(null, "Activity"));
    const select = document.querySelector("[name=node]"),
      old = select.value;
    select.replaceChildren(
      ...d.places.map((l) => new Option(l.name + " · " + l.region, l.id)),
    );
    if (d.places.some((x) => x.id === old)) select.value = old;
    document.querySelector("#placeLabel").hidden = false;
  },
  buttons(card, o) {
    btn(card, "Overview", () => open(o, "Overview"), "chosen");
    if (o.state === "running") btn(card, "Console", () => open(o, "Console"));
    btn(card, "Settings", () => open(o, "Settings"));
  },
};

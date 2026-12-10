// Smart Home page. Talks only to the Cloudflare Worker; the Govee key never reaches this page.
// Devices, rooms, scenes and quick colors all come from lights.json.
{
const KEY = "sh-passcode";
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const store = {
  get() { try { return localStorage.getItem(KEY); } catch { return null; } },
  set(v) { try { localStorage.setItem(KEY, v); } catch {} },
  clear() { try { localStorage.removeItem(KEY); } catch {} },
};

let cfg = null, code = store.get();
const S = {};     // S[id] = {on, bri, rgb, kelvin, online, known}
const refs = {};  // DOM references per light and per room

// ---------- status line ----------
let failures = [], flushTimer = null, busyCount = 0, skipped = 0, doneText = "Done.";
function say(text, bad = false) { $("status").textContent = text; $("status").classList.toggle("bad", bad); }
function fail(dev, err) { failures.push({ name: dev.name, why: String(err.message || err) }); scheduleReport(); }
function scheduleReport() { clearTimeout(flushTimer); flushTimer = setTimeout(report, 250); }
function report() {
  if (busyCount > 0) return; // wait for the batch to finish
  if (failures.length) {
    const why = [...new Set(failures.map((f) => f.why))].join(" ");
    const names = [...new Set(failures.map((f) => f.name))];
    say(`Couldn't change ${names.length === 1 ? names[0] : names.length + " lights (" + names.join(", ") + ")"}: ${why} ${names.length === 1 ? "It was" : "They were"} put back.`, true);
  } else if (skipped) {
    say(`${doneText} Skipped ${skipped} offline light${skipped === 1 ? "" : "s"}.`);
  } else say(doneText);
  doneText = "Done.";
  failures = []; skipped = 0;
}

// ---------- Worker API ----------
// Test mode (open the page with ?test): only lights.json's testDevice really changes.
// Commands for every other light are faked here and never leave the page.
const TEST = new URLSearchParams(location.search).has("test");
let testId = null;
async function api(path, body) {
  if (TEST && path === "/control" && body.device !== testId) {
    await new Promise((r) => setTimeout(r, 300));
    return { code: 200, msg: "test mode: not sent" };
  }
  const res = await fetch(cfg.workerUrl + path, {
    method: body ? "POST" : "GET",
    headers: body ? { "X-HQ-Passcode": code, "Content-Type": "application/json" } : { "X-HQ-Passcode": code },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch {}
  if (res.status === 401) { lock("That passcode didn't work. Enter it again."); throw new Error("Wrong passcode."); }
  if (res.status === 429) throw new Error("Too many changes at once. Wait a minute.");
  if (!res.ok) throw new Error(data.error || data.capability?.state?.errorMsg || data.msg || `Error ${res.status}.`);
  return data;
}

// At most 3 calls to the Worker at a time, so big batches stay reliable.
let active = 0; const waiting = [];
function queued(fn) { return new Promise((res, rej) => { waiting.push({ fn, res, rej }); pump(); }); }
function pump() {
  while (active < 3 && waiting.length) {
    const { fn, res, rej } = waiting.shift(); active++;
    fn().then(res, rej).finally(() => { active--; pump(); });
  }
}

// ---------- optimistic changes with rollback ----------
async function change(dev, patch, cmds) {
  const s = S[dev.id], before = { ...s };
  Object.assign(s, patch); paint();
  busyCount++; say("Updating…");
  try {
    for (const [instance, value] of cmds) await queued(() => api("/control", { device: dev.id, instance, value }));
    s.online = true;
  } catch (e) {
    // Roll back only what this change set and nothing newer has replaced.
    for (const k of Object.keys(patch)) if (s[k] === patch[k]) s[k] = before[k];
    if (/offline/i.test(e.message)) s.online = false;
    paint(); fail(dev, e);
  } finally { busyCount--; scheduleReport(); }
}
const turnOn = (dev) => (S[dev.id].on ? [] : [["powerSwitch", 1]]);
const setPower = (dev, on) => change(dev, { on }, [["powerSwitch", on ? 1 : 0]]);
const setBri = (dev, bri) => change(dev, { bri, on: true }, [...turnOn(dev), ["brightness", bri]]);
const hexToInt = (h) => parseInt(h.slice(1), 16);
const intToHex = (n) => "#" + n.toString(16).padStart(6, "0");
const setRgb = (dev, hex) => change(dev, { rgb: hexToInt(hex), kelvin: null, on: true }, [...turnOn(dev), ["colorRgb", hexToInt(hex)]]);
const setKelvin = (dev, k) => change(dev, { kelvin: k, on: true }, [...turnOn(dev), ["colorTemperatureK", k]]);
const setQuick = (dev, q) => (q.kelvin ? setKelvin(dev, q.kelvin) : setRgb(dev, q.rgb));

// Bulk actions skip lights Govee says are offline.
function forEachOnline(devs, fn) {
  const live = devs.filter((d) => S[d.id].online !== false);
  skipped += devs.length - live.length;
  if (!live.length) scheduleReport();
  live.forEach(fn);
}

// Sliders and colour pickers send only the value you stop on.
const timers = {};
function debounce(key, fn, ms = 400) { clearTimeout(timers[key]); timers[key] = setTimeout(fn, ms); }

// ---------- drawing ----------
const kelvinHex = (k) => (k <= 3200 ? "#ffc98a" : k <= 4800 ? "#ffe6c7" : "#eef3ff");
const lightHex = (s) => (s.kelvin ? kelvinHex(s.kelvin) : s.rgb != null ? intToHex(s.rgb) : "#ffffff");
const devsIn = (room) => cfg.devices.filter((d) => d.room === room);

function range(label, onInput) {
  const wrap = el("label", "range"), input = el("input"), out = el("output");
  input.type = "range"; input.min = 1; input.max = 100; input.value = 100; input.setAttribute("aria-label", label);
  input.oninput = () => { out.textContent = input.value + "%"; onInput(+input.value); };
  out.textContent = "100%";
  wrap.append(input, out);
  return { wrap, input, out };
}
function colorInput(label, onInput) {
  const c = el("input"); c.type = "color"; c.value = "#ffffff"; c.setAttribute("aria-label", label);
  c.oninput = () => onInput(c.value);
  return c;
}
function switchBtn(label, onClick) {
  const b = el("button", "switch"); b.type = "button"; b.setAttribute("role", "switch"); b.setAttribute("aria-label", label);
  b.setAttribute("aria-checked", "false"); b.onclick = onClick; return b;
}

function build() {
  const rooms = $("rooms"); rooms.replaceChildren();
  for (const room of cfg.rooms) {
    const devs = devsIn(room); if (!devs.length) continue;
    const card = el("div", "card"), head = el("div", "roomhead"), h = el("h2", null, room);
    const sw = switchBtn(room + " on or off", () => {
      const anyOn = devs.some((d) => S[d.id].on && S[d.id].online !== false);
      forEachOnline(devs, (d) => setPower(d, !anyOn));
    });
    head.append(h, sw);
    const ctl = el("div", "roomctl");
    const r = range(room + " brightness", (v) => debounce("room-bri-" + room, () => forEachOnline(devs, (d) => setBri(d, v))));
    const c = colorInput(room + " color", (hex) => debounce("room-rgb-" + room, () => forEachOnline(devs, (d) => setRgb(d, hex))));
    ctl.append(r.wrap, c);
    card.append(head, ctl);
    refs["room:" + room] = { sw, bri: r.input, out: r.out };

    for (const dev of devs) {
      const box = el("div", "light"), lh = el("div", "lighthead"), name = el("button", "name");
      const dot = el("i", "dot"), txt = el("span"), sub = el("small", null, "");
      name.type = "button"; name.setAttribute("aria-expanded", "false");
      txt.append(document.createTextNode(dev.name), sub);
      name.append(dot, txt, el("span", "chev", "›"));
      const lsw = switchBtn(dev.name + " on or off", () => setPower(dev, !S[dev.id].on));
      lh.append(name, lsw);
      const panel = el("div", "panel"); panel.hidden = true;
      const lc = el("div", "lightctl");
      const lr = range(dev.name + " brightness", (v) => debounce("bri-" + dev.id, () => setBri(dev, v)));
      const lcol = colorInput(dev.name + " color", (hex) => debounce("rgb-" + dev.id, () => setRgb(dev, hex)));
      lc.append(lr.wrap, lcol);
      const chips = el("div", "chips");
      for (const q of cfg.quickColors) {
        const b = el("button"), sw2 = el("i"); b.type = "button";
        sw2.style.background = q.swatch || q.rgb; b.append(sw2, document.createTextNode(q.name));
        b.onclick = () => setQuick(dev, q); chips.append(b);
      }
      panel.append(lc, chips);
      name.onclick = () => { panel.hidden = !panel.hidden; box.classList.toggle("open", !panel.hidden); name.setAttribute("aria-expanded", !panel.hidden); };
      box.append(lh, panel); card.append(box);
      refs[dev.id] = { box, dot, sub, sw: lsw, bri: lr.input, out: lr.out, color: lcol };
    }
    rooms.append(card);
  }
}

function paint() {
  for (const dev of cfg.devices) {
    const s = S[dev.id], r = refs[dev.id]; if (!r) continue;
    const lit = s.on && s.online !== false; // Govee keeps an offline light's last state; show it as off
    r.sw.setAttribute("aria-checked", lit ? "true" : "false");
    r.dot.style.background = lit ? lightHex(s) : "#e9e3e5";
    r.box.classList.toggle("offline", s.online === false);
    r.sub.textContent = s.online === false ? "Offline" : !s.known && s.on == null ? "Status not loaded" : s.on ? `On · ${s.bri ?? "–"}%` : "Off";
    if (document.activeElement !== r.bri && s.bri != null) { r.bri.value = s.bri; r.out.textContent = s.bri + "%"; }
    if (document.activeElement !== r.color && s.rgb != null && !s.kelvin) r.color.value = intToHex(s.rgb);
  }
  for (const room of cfg.rooms) {
    const r = refs["room:" + room]; if (!r) continue;
    const devs = devsIn(room).filter((d) => S[d.id].online !== false), on = devs.filter((d) => S[d.id].on);
    r.sw.setAttribute("aria-checked", on.length === 0 ? "false" : on.length === devs.length ? "true" : "mixed");
    if (document.activeElement !== r.bri && on.length) {
      const avg = Math.round(on.reduce((t, d) => t + (S[d.id].bri ?? 100), 0) / on.length);
      r.bri.value = avg; r.out.textContent = avg + "%";
    }
  }
}

// ---------- live status (loaded on open and by Refresh; never polled) ----------
let loading = false;
function readState(id, data) {
  const caps = {};
  for (const c of data?.payload?.capabilities || []) caps[c.instance] = c.state?.value;
  const s = S[id];
  s.online = caps.online !== false;
  s.on = caps.powerSwitch === 1;
  s.bri = Number.isInteger(caps.brightness) ? caps.brightness : s.bri;
  const rgb = caps.colorRgb, k = caps.colorTemperatureK;
  if (k > 0 && !rgb) { s.kelvin = k; } else if (Number.isInteger(rgb)) { s.rgb = rgb; s.kelvin = null; }
  s.known = true;
}
async function loadStatus() {
  if (loading) return;
  loading = true; $("refresh").disabled = true; say("Loading light status…");
  const failed = [];
  await Promise.all(cfg.devices.map((d) =>
    queued(() => api("/state", { device: d.id }))
      .then((data) => readState(d.id, data))
      .catch(() => { failed.push(d.name); S[d.id].known = false; })
  ));
  loading = false; $("refresh").disabled = false; paint();
  if (!code) return; // passcode was rejected; the gate is showing
  const off = cfg.devices.filter((d) => S[d.id].known && S[d.id].online === false).map((d) => d.name);
  const bits = [];
  if (failed.length) bits.push(`Couldn't read ${failed.join(", ")}.`);
  if (off.length) bits.push(`Offline: ${off.join(", ")}.`);
  say(bits.length ? "Status loaded. " + bits.join(" ") : "Status loaded. All lights online.", failed.length > 0);
  if (TEST) say("Test mode: only " + cfg.testDevice + " really changes. " + $("status").textContent);
}

// ---------- scenes ----------
function sceneCmds(dev, want) {
  const s = S[dev.id], cmds = [], patch = {};
  if (!want) { // this light should be off
    if (s.on !== false) { cmds.push(["powerSwitch", 0]); patch.on = false; }
    return { cmds, patch };
  }
  if (s.on !== true) cmds.push(["powerSwitch", 1]);
  patch.on = true;
  if (want.kelvin) { cmds.push(["colorTemperatureK", want.kelvin]); Object.assign(patch, { kelvin: want.kelvin }); }
  if (want.rgb) { cmds.push(["colorRgb", hexToInt(want.rgb)]); Object.assign(patch, { rgb: hexToInt(want.rgb), kelvin: null }); }
  if (want.brightness) { cmds.push(["brightness", want.brightness]); patch.bri = want.brightness; }
  return { cmds, patch };
}
async function runScene(scene, btn) {
  const wants = new Map();
  for (const step of scene.set)
    for (const d of cfg.devices)
      if (step.devices === "all" || step.devices.includes(d.name)) wants.set(d.id, step);
  const devs = cfg.devices.filter((d) => wants.has(d.id) || scene.others === "off");
  btn.setAttribute("aria-busy", "true");
  doneText = scene.name + " is on.";
  const jobs = [];
  forEachOnline(devs, (d) => {
    const { cmds, patch } = sceneCmds(d, wants.get(d.id));
    if (cmds.length) jobs.push(change(d, patch, cmds));
  });
  if (!jobs.length) scheduleReport(); // everything already matched the scene
  await Promise.all(jobs);
  btn.removeAttribute("aria-busy");
}
function buildScenes() {
  $("scenes").replaceChildren(...cfg.scenes.map((sc) => {
    const b = el("button", null, sc.name); b.type = "button";
    b.onclick = () => runScene(sc, b);
    return b;
  }));
  $("scenes-card").hidden = !cfg.scenes.length;
}

// ---------- passcode gate ----------
function lock(msg) {
  code = null; store.clear();
  $("home").hidden = true; $("gate").hidden = false; $("gate-msg").textContent = msg || "";
  say("Locked.");
  $("gate-code").focus();
}
async function unlock() {
  $("gate").hidden = true; $("home").hidden = false;
  loadStatus();
}
$("gate-form").onsubmit = async (e) => {
  e.preventDefault();
  const v = $("gate-code").value.trim(); if (!v) return;
  code = v; $("gate-msg").textContent = ""; say("Checking passcode…");
  try { await api("/devices"); store.set(v); $("gate-code").value = ""; unlock(); }
  catch (err) { if (code) { $("gate-msg").textContent = "Couldn't reach your lights: " + err.message; say(""); } }
};
let armed = false;
$("forget").onclick = () => {
  if (!armed) { armed = true; $("forget").textContent = "Tap again to forget this device"; setTimeout(() => { armed = false; $("forget").textContent = "Forget this device"; }, 4000); return; }
  armed = false; $("forget").textContent = "Forget this device";
  lock("This device forgot the passcode.");
};

// ---------- master controls ----------
$("all-on").onclick = () => forEachOnline(cfg.devices, (d) => setPower(d, true));
$("all-off").onclick = () => forEachOnline(cfg.devices, (d) => setPower(d, false));
$("refresh").onclick = loadStatus;

// ---------- start ----------
(async () => {
  try {
    cfg = await (await fetch("lights.json", { cache: "no-store" })).json();
  } catch { say("Couldn't load lights.json. Reload the page.", true); return; }
  for (const d of cfg.devices) S[d.id] = { on: null, bri: null, rgb: null, kelvin: null, online: null, known: false };
  testId = cfg.devices.find((d) => d.name === cfg.testDevice)?.id ?? null;
  if (TEST) document.querySelector(".navsub").textContent = "Test mode: only " + (cfg.testDevice || "no light") + " changes";
  build(); buildScenes(); paint();
  if (code) unlock(); else lock();
})();
}

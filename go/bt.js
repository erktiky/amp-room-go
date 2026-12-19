/* Amp Room Go: the Amp Room page without the PC.
   The page talks to the NUX Mighty 8BT MKII itself and answers the same api() calls the
   PC server (server.py) answers, so index.html works unchanged:
     - Bluetooth LE MIDI through Web Bluetooth: Bluefy on the iPhone, Chrome on Android/desktop
     - USB MIDI through Web MIDI: Chrome/Edge/Firefox on a laptop with the USB cable in
   Same protocol and logic as nuxamp.py / server.py (tables: Mightier Amp, MIT).
   Not here (they need the PC): Listen on PC, Guitar in mic, PC playing mode.
   The tuner uses the phone's microphone. Save backups stay on this device (More → Backups). */
(() => {
"use strict";
const MIDI_SVC = "03b80e5a-ede8-4b33-a751-6ce34ec4c700";
const MIDI_CHR = "7772e5db-3868-4112-a1a9-f2669d106bf3";
const HDR = [0x43, 0x58, 0x70];
const BLOCKS = ["gate", "efx", "amp", "cab", "mod", "delay", "reverb"];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const now = () => Date.now() / 1000;
const hex = a => a.map(b => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");

class AmpError extends Error {}

let T = null, SLOTS = null, MASTER_DATA = 0, MASTER_CC = 0, FACTORY = null;
let CAB_LEVEL_DATA = 0;

async function loadTables() {
  if (T) return;
  T = await (await fetch("mk2_tables.json")).json();
  SLOTS = T.slots; MASTER_DATA = T.data_index.MASTER; MASTER_CC = T.cc.MASTER;
  CAB_LEVEL_DATA = SLOTS.cab.items[0].params.find(p => p.name === "Level").data;
  try { FACTORY = (await (await fetch("factory.syx.txt")).text()).trim().split("\n"); } catch (e) { FACTORY = null; }
}

// ---------------------------------------------------------------- transports
function dataLen(s) {
  if (s >= 0x80 && s < 0xC0 || s >= 0xE0 && s < 0xF0 || s === 0xF2) return 2;
  if (s >= 0xC0 && s < 0xE0 || s === 0xF1 || s === 0xF3) return 1;
  return 0;
}

/** Bluetooth LE MIDI (the MIDI-over-BLE spec: header byte, timestamp bytes, SysEx split over packets). */
class BleTransport {
  constructor() { this.via = "Bluetooth"; this.sx = null; this.rs = 0; this.q = Promise.resolve(); this.onmsg = null; this.onclose = null; }
  async connect(dev) {
    if (!navigator.bluetooth) throw new AmpError("No Bluetooth in this browser. On the iPhone, open this page in the Bluefy app.");
    this.dev = dev || await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: "NUX" }, { namePrefix: "NGA" }, { services: [MIDI_SVC] }], optionalServices: [MIDI_SVC] });
    this.dev.addEventListener("gattserverdisconnected", () => { this.ch = null; this.onclose && this.onclose(); });
    let srv = null;
    for (let i = 0; i < 3 && !srv; i++) {
      try { srv = await this.dev.gatt.connect(); } catch (e) { if (i === 2) throw new AmpError("Couldn't connect to the amp over Bluetooth: " + e.message + ". Close the MightyAmp app (the amp takes one Bluetooth controller)."); await sleep(600); }
    }
    const svc = await srv.getPrimaryService(MIDI_SVC);
    this.ch = await svc.getCharacteristic(MIDI_CHR);
    this.ch.addEventListener("characteristicvaluechanged", e => {
      const v = e.target.value; this.parse(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    });
    await this.ch.startNotifications();
    try { await this.ch.readValue(); } catch (e) {}   // the BLE MIDI spec asks for one read after connecting
    this.name = this.dev.name || "NUX amp";
  }
  close() { try { this.dev && this.dev.gatt.connected && this.dev.gatt.disconnect(); } catch (e) {} this.ch = null; }
  get ok() { return !!(this.ch && this.dev && this.dev.gatt.connected); }
  emit(m) { this.onmsg && this.onmsg(m); }
  parse(p) {
    if (p.length < 2 || !(p[0] & 0x80)) return;
    let i = 1;
    while (i < p.length) {
      const b = p[i];
      if (this.sx) {                                   // inside a SysEx (it may span many packets)
        if (!(b & 0x80)) { this.sx.push(b); i++; continue; }
        const nx = p[i + 1];
        if (nx === 0xF7) { this.sx.push(0xF7); const m = this.sx; this.sx = null; this.emit(m); i += 2; continue; }
        if (nx === undefined) { i++; continue; }
        if (nx >= 0xF8) { i += 2; continue; }          // real-time byte inside a SysEx
        if (!(nx & 0x80)) { i++; continue; }           // stray timestamp: keep going
        this.sx = null; continue;                      // a new message: the SysEx was cut off
      }
      if (b & 0x80) {                                  // timestamp
        i++; if (i >= p.length) break;
        const s = p[i];
        if (s & 0x80) {
          if (s === 0xF0) { this.sx = [0xF0]; i++; continue; }
          if (s >= 0xF8) { i++; continue; }
          this.rs = s; i++;
        }
      }
      const n = dataLen(this.rs), d = [];
      while (d.length < n && i < p.length && !(p[i] & 0x80)) d.push(p[i++]);
      if (this.rs && d.length === n) this.emit([this.rs, ...d]);
      else if (!d.length && i < p.length && !(p[i] & 0x80)) i++;
    }
  }
  frame(msg) {
    const MAX = 20, ts = Date.now() & 0x1FFF, h = 0x80 | (ts >> 7), t = 0x80 | (ts & 0x7F);
    if (msg[0] !== 0xF0) return [[h, t, ...msg]];
    const out = []; let cur = [h, t, 0xF0];
    for (const b of msg.slice(1, -1)) { if (cur.length >= MAX) { out.push(cur); cur = [h]; } cur.push(b); }
    if (cur.length + 2 > MAX) { out.push(cur); cur = [h]; }
    cur.push(t, 0xF7); out.push(cur);
    return out;
  }
  send(msg) {
    const run = async () => {
      if (!this.ok) throw new AmpError("Bluetooth connection lost.");
      for (const pk of this.frame(msg)) {
        const data = new Uint8Array(pk);
        if (this.ch.writeValueWithoutResponse) await this.ch.writeValueWithoutResponse(data);
        else await this.ch.writeValue(data);
      }
    };
    const p = this.q.then(run, run); this.q = p.catch(() => {}); return p;
  }
}

/** USB MIDI through Web MIDI (laptop with the cable in). */
class UsbTransport {
  constructor() { this.via = "USB"; this.onmsg = null; this.onclose = null; }
  async connect() {
    if (!navigator.requestMIDIAccess) throw new AmpError("No Web MIDI in this browser (use Chrome, Edge or Firefox).");
    let acc;
    try { acc = await navigator.requestMIDIAccess({ sysex: true }); } catch (e) { throw new AmpError("MIDI access was refused: " + e.message); }
    const pick = m => [...m.values()].find(p => /NUX|NGA/i.test(p.name || ""));
    this.inp = pick(acc.inputs); this.out = pick(acc.outputs);
    if (!this.inp || !this.out) throw new AmpError("The amp's USB MIDI port wasn't found. Is the cable in and the amp on?");
    this.inp.onmidimessage = e => this.onmsg && this.onmsg([...e.data]);
    acc.onstatechange = e => { if (e.port === this.out && e.port.state === "disconnected") { this.dead = true; this.onclose && this.onclose(); } };
    this.name = this.out.name;
  }
  close() { try { this.inp.onmidimessage = null; } catch (e) {} this.dead = true; }
  get ok() { return !this.dead && this.out && this.out.state !== "disconnected"; }
  send(msg) { if (!this.ok) return Promise.reject(new AmpError("USB MIDI port lost.")); this.out.send(msg); return Promise.resolve(); }
}

// ---------------------------------------------------------------- the amp (port of nuxamp.Amp)
class Amp {
  constructor(tr) { this.tr = tr; this.via = tr.via; this.waiters = []; tr.onmsg = m => this.onMsg(m); }
  onMsg(m) {
    if (m[0] !== 0xF0) return;
    const d = m.slice(1, m[m.length - 1] === 0xF7 ? -1 : undefined);
    for (const w of [...this.waiters]) w(d);
  }
  sysex(type, dir, data = []) { return this.tr.send([0xF0, ...HDR, type, dir, ...data, 0xF7]); }
  async cc(control, value, gap = 30) { await this.tr.send([0xB0, control, clamp(Math.round(value), 0, 127)]); await sleep(gap); }
  async program(n0) { await this.tr.send([0xC0, n0]); await sleep(300); }
  wait(match, timeout, msg) {
    let w, to;
    const p = new Promise((res, rej) => {
      w = d => { const r = match(d); if (r !== undefined) res(r); };
      to = setTimeout(() => rej(new AmpError(msg)), timeout);
      this.waiters.push(w);
    });
    return p.finally(() => { clearTimeout(to); this.waiters = this.waiters.filter(x => x !== w); });
  }
  isReply(d, type) { return d[0] === 0x43 && d[1] === 0x58 && d[2] === 0x70 && d[3] === type && d[4] === 2; }
  /** (index, payload) for a preset reply; whole replies and 3-part chunked ones, like _collect. */
  async query(type, data = [], timeout = 2500) {
    const parts = [];
    const got = this.wait(d => {
      if (!this.isReply(d, type)) return;
      if (d.length > 120) return [d[5], d.slice(6)];
      parts.push(d.slice(5));
      if (parts.length === 3) { parts.sort((a, b) => a[1] - b[1]); return [parts[0][0], parts.flatMap(p => p.slice(2))]; }
    }, timeout, "The amp did not answer.");
    await this.sysex(type, 2, data);
    return got;
  }
  async readStored(n0) { return (await this.query(0x0B, [n0]))[1]; }
  readCurrent() { return this.query(0x0C); }
  async readDrums() {
    const got = this.wait(d => {
      if (!this.isReply(d, 0x19) || d.length < 13) return;
      const v = d.slice(5, 13);
      return { enabled: v[0] > 0 ? 1 : 0, style: v[1], level: v[2], bass: v[3], middle: v[4], treble: v[5], tempo: (v[6] << 7) | v[7] };
    }, 1500, "The amp did not report its drum settings.");
    await this.sysex(0x19, 2, [0, 0, 0, 0, 0, 0, 0, 0]);
    return got;
  }
  async save(n0) { await this.sysex(0x75, 1, [48, n0]); await sleep(500); }
}

// ---------------------------------------------------------------- payload helpers (port of nuxamp.py)
function itemFor(b, raw) { return SLOTS[b].items.find(i => i.nux === (raw & 0x3F)); }
function decode(d) {
  const out = { master: d[MASTER_DATA], blocks: {} };
  for (const b of BLOCKS) {
    const raw = d[SLOTS[b].head_data], it = itemFor(b, raw), knobs = {};
    for (const p of (it ? it.params : [])) knobs[p.name] = d[p.data];
    out.blocks[b] = { on: !(raw & 0x40), model: it ? it.name : "#" + (raw & 0x3F), knobs };
  }
  return out;
}
const same = (a, b) => JSON.stringify(decode(a)) === JSON.stringify(decode(b));
function findModel(block, name) {
  const items = SLOTS[block].items, k = s => s.toLowerCase().replace(/ /g, "");
  const it = items.find(i => k(i.name) === k(name)) || items.find(i => i.name.toLowerCase().includes(name.toLowerCase()));
  if (!it) throw new AmpError(`No ${block} model like '${name}'.`);
  return it;
}
async function applyPayload(amp, d) {
  for (const b of BLOCKS) {
    const s = SLOTS[b], raw = d[s.head_data];
    await amp.cc(s.head_cc, raw);
    const it = itemFor(b, raw);
    for (const p of (it ? it.params : [])) if (p.cc != null) await amp.cc(p.cc, d[p.data]);
  }
  await amp.cc(MASTER_CC, d[MASTER_DATA]);
}
async function applyDiff(amp, frm, to, gap = 8) {
  let sent = 0;
  for (const b of BLOCKS) {
    const s = SLOTS[b], h = s.head_data, it = itemFor(b, to[h]);
    const modelChanged = (frm[h] & 0x3F) !== (to[h] & 0x3F);
    if (frm[h] !== to[h]) { await amp.cc(s.head_cc, to[h], gap); sent++; }
    for (const p of (it ? it.params : []))
      if (p.cc != null && (modelChanged || frm[p.data] !== to[p.data])) { await amp.cc(p.cc, to[p.data], gap); sent++; }
  }
  if (frm[MASTER_DATA] !== to[MASTER_DATA]) { await amp.cc(MASTER_CC, to[MASTER_DATA], gap); sent++; }
  return sent;
}
function factoryLine(n0) {
  if (!FACTORY || !FACTORY[n0]) throw new AmpError("Factory sounds not loaded (open this page once with internet).");
  return FACTORY[n0].trim().split(/\s+/).map(x => parseInt(x, 16)).slice(7, -1);
}

// ---------------------------------------------------------------- backups on this device
const BK = "ampgo.backups";
function backups() { try { return JSON.parse(localStorage.getItem(BK)) || []; } catch (e) { return []; } }
function addBackup(slot, payload, why) {
  const list = backups();
  list.unshift({ t: new Date().toISOString().slice(0, 19), slot, why,
                 line: hex([0xF0, ...HDR, 0x0B, 2, slot - 1, ...payload, 0xF7]) });
  localStorage.setItem(BK, JSON.stringify(list.slice(0, 40)));
  return `this device (${why}, More → Backups)`;
}

// ---------------------------------------------------------------- controller (port of server.Ctl)
const SVKEY = "ampgo.sharedvol";
const svCfg = Object.assign({ on: true, value: 9 }, JSON.parse(localStorage.getItem(SVKEY) || "{}"));

class Ctl {
  constructor() {
    this.amp = null; this.stored = {}; this.gen = 0; this.released = true; this.chain = Promise.resolve();
    this.drums = { enabled: 0, style: 0, level: 50, bass: 50, middle: 50, treble: 50, tempo: 100 };
    this.live = null;
    // shared volume (server.SharedVol)
    this.sv = { slot: null, busy: false, timer: null, msg: "" };
    // compare (server.Compare)
    this.cmp = { on: false, mode: "auto", interval: 5, playing: null, switchedAt: 0, a: null, b: null, slot: null, aSlot: null, timer: null };
  }
  lock(fn) { const p = this.chain.then(fn, fn); this.chain = p.catch(() => {}); return p; }

  async connect(kind) {
    await loadTables();
    if (this.amp) { try { this.amp.tr.close(); } catch (e) {} }
    this.amp = null; this.stored = {};
    const tr = kind === "usb" ? new UsbTransport() : new BleTransport();
    await tr.connect();
    tr.onclose = () => { if (this.amp && this.amp.tr === tr) { this.amp = null; this.released = true; this.stored = {}; window.dispatchEvent(new Event("ampgo-lost")); } };
    this.amp = new Amp(tr); this.gen++; this.released = false;
    localStorage.setItem("ampgo.via", kind);
  }
  ensure() {
    if (this.amp && this.amp.tr.ok) return this.amp;
    this.released = true;
    const e = new AmpError("Not connected. Tap Connect (amp on, MightyAmp app closed)."); e.released = true; throw e;
  }
  async storedPayload(n0, refresh = false) {
    if (refresh || !this.stored[n0]) this.stored[n0] = await this.ensure().readStored(n0);
    return this.stored[n0];
  }

  async state() {
    const amp = this.ensure();
    let [n0, live] = await amp.readCurrent();
    if (await this.svSync(amp, n0, live)) [n0, live] = await amp.readCurrent();
    this.live = live; this.activeN0 = n0;
    const stored = await this.storedPayload(n0);
    try { this.drums = await amp.readDrums(); } catch (e) {}
    return { connected: true, via: amp.via, gen: this.gen, active: n0 + 1, live: decode(live),
             edited: !same(live, stored), drums: this.drums, pc: null, sv: this.svStatus() };
  }
  async presets(refresh) { const out = {}; for (let n0 = 0; n0 < 7; n0++) out[n0 + 1] = decode(await this.storedPayload(n0, refresh)); return out; }

  async currentItem(amp, block) {
    const [, d] = await amp.readCurrent(); this.live = d;
    const raw = d[SLOTS[block].head_data];
    return [itemFor(block, raw), !(raw & 0x40)];
  }

  async act(action, body) {
    const amp = this.ensure();
    if (this.cmp.on && ["set", "model", "toggle", "preset", "revert", "factory", "save"].includes(action)) await this.cmpStop("B");
    if (action === "preset") { await amp.program(+body.n - 1); }
    else if (action === "set") {
      const vals = Object.assign({}, body.values); let models = {};
      for (const [key, v0] of Object.entries(vals)) {
        const val = Math.round(+v0);
        if (!(val >= 0 && val <= 100)) throw new AmpError(`${key}: values are 0-100`);
        if (key === "master") {
          if (val > 70 && !body.loud) throw new AmpError("Volume above 70 (+4.8 dB) is blocked.");
          await amp.cc(MASTER_CC, val);
          if (svCfg.on) this.svSlider(val);
          continue;
        }
        const [block, knob] = key.split(".");
        if (!models[block]) {
          const raw = this.live ? this.live[SLOTS[block].head_data] : null;
          models[block] = raw != null ? itemFor(block, raw) : (await this.currentItem(amp, block))[0];
        }
        const k = s => s.toLowerCase().replace(/ /g, "");
        let p = models[block].params.find(p => k(p.name) === k(knob));
        if (!p) { models[block] = (await this.currentItem(amp, block))[0]; p = models[block].params.find(p => k(p.name) === k(knob)); }
        if (!p) throw new AmpError(`${models[block].name} has no '${knob}'.`);
        await amp.cc(p.cc, val);
        if (this.live) this.live[p.data] = val;
      }
    }
    else if (action === "model") {
      const it = findModel(body.block, body.name), [, on] = await this.currentItem(amp, body.block);
      await amp.cc(SLOTS[body.block].head_cc, it.nux | (on ? 0 : 0x40));
    }
    else if (action === "toggle") {
      const [it] = await this.currentItem(amp, body.block);
      await amp.cc(SLOTS[body.block].head_cc, it.nux | (body.on ? 0 : 0x40));
    }
    else if (action === "revert") { const [n0] = await amp.readCurrent(); await applyPayload(amp, await this.storedPayload(n0, true)); }
    else if (action === "factory") { const [n0] = await amp.readCurrent(); await applyPayload(amp, factoryLine(n0)); }
    else if (action === "save") {
      const n0 = +body.n - 1, old = await amp.readStored(n0);
      const where = addBackup(n0 + 1, old, `preset ${n0 + 1} before saving`);
      if (svCfg.on) await amp.cc(MASTER_CC, svCfg.value);
      const [, live] = await amp.readCurrent();
      await amp.save(n0);
      const nw = await amp.readStored(n0); this.stored[n0] = nw;
      if (!same(nw, live)) throw new AmpError("Saved, but the stored preset differs from what was playing. Check it.");
      return { ok: true, backup: where };
    }
    else if (action === "drums") return this.doDrums(amp, body);
    else throw new AmpError("unknown action " + action);
    return { ok: true };
  }

  async doDrums(amp, body) {
    const C = T.cc, cc = { enabled: C.DRUMENABLE, style: C.DRUMTYPE, level: C.DRUMLEVEL, bass: C.DRUM_BASS, middle: C.DRUM_MIDDLE, treble: C.DRUM_TREBLE };
    let cur; try { cur = await amp.readDrums(); } catch (e) { cur = Object.assign({}, this.drums); }
    const want = Object.assign({}, cur); let keys = Object.keys(cur).filter(k => k in body);
    for (const k of keys) want[k] = Math.round(+body[k]);
    if (body.enabled) keys = Object.keys(cur);
    for (const k of keys) if (k in cc && k !== "enabled") await amp.cc(cc[k], want[k]);
    if (keys.includes("enabled")) await amp.cc(cc.enabled, want.enabled ? 1 : 0);
    if (keys.includes("tempo")) {
      const t = clamp(want.tempo, 40, 300);
      await amp.sysex(0x19, 1, [want.enabled, want.style, want.level, want.bass, want.middle, want.treble, t >> 7, t & 0x7F]);
      if (body.enabled) await amp.cc(cc.style, want.style);
    }
    await sleep(150);
    try { this.drums = await amp.readDrums(); } catch (e) { this.drums = want; }
    return { ok: true, drums: this.drums };
  }

  // ---- same volume on all presets
  svStatus() { return { on: !!svCfg.on, value: svCfg.value, busy: this.sv.busy, pending: !!this.sv.timer, msg: this.sv.msg }; }
  svSave(mine) { localStorage.setItem(SVKEY, JSON.stringify({ on: svCfg.on, value: svCfg.value })); if (mine) localStorage.setItem(SVKEY + ".t", String(Date.now() / 1000)); }
  // A volume change is saved into the playing preset; each other preset gets it the moment it's picked
  // (saved in place), so the amp never steps through the presets on its own (owner report 2026-12-19).
  // Only switching the feature on writes all 7 at once (svWriteAll, which steps through them).
  async svSync(amp, n0, live) {
    if (!svCfg.on || this.sv.busy || this.sv.timer || this.cmp.on || n0 === this.sv.slot) return false;
    this.sv.slot = n0;
    let changed = false;
    if (live[MASTER_DATA] !== svCfg.value) { await amp.cc(MASTER_CC, svCfg.value); changed = true; }
    try { if (await this.svStoreHere(amp, n0, live)) changed = true; }
    catch (e) { this.sv.msg = "Couldn't save the volume: " + e.message; }
    return changed;
  }
  // Save the shared volume into preset n0 while it's the one playing (no switching). Never when the live
  // sound has unsaved edits (anything besides the volume differs from the stored preset).
  async svStoreHere(amp, n0, live) {
    const value = svCfg.value, stored = await this.storedPayload(n0);
    if (stored[MASTER_DATA] === value) return false;
    const a = [...live], b = [...stored]; a[MASTER_DATA] = b[MASTER_DATA] = 0;
    if (!same(a, b)) return false;
    this.sv.busy = true;
    try {
      addBackup(n0 + 1, stored, "before the shared volume");
      await amp.cc(MASTER_CC, value); await amp.save(n0);
      const nw = await amp.readStored(n0); this.stored[n0] = nw;
      if (nw[MASTER_DATA] !== value) throw new AmpError(`preset ${n0 + 1} kept volume ${nw[MASTER_DATA]}`);
    } finally { this.sv.busy = false; }
    this.sv.msg = `Saved into preset ${n0 + 1} at ${new Date().toTimeString().slice(0, 5)}; the others get it when you next pick them.`;
    return true;
  }
  svSlider(val) {
    svCfg.value = clamp(Math.round(val), 0, 100); this.svSave(true);
    clearTimeout(this.sv.timer);
    this.sv.timer = setTimeout(() => this.svFlush(), 2000);
  }
  svFlush() {
    this.sv.timer = null;
    if (this.cmp.on) { this.sv.timer = setTimeout(() => this.svFlush(), 3000); return; }
    this.lock(async () => {
      const amp = this.ensure(), [n0, live] = await amp.readCurrent();
      this.sv.slot = n0;
      if (!(await this.svStoreHere(amp, n0, live)) && (await this.storedPayload(n0))[MASTER_DATA] !== svCfg.value)
        this.sv.msg = `Preset ${n0 + 1} has unsaved edits, so its stored volume wasn't changed.`;
    }).catch(e => { this.sv.msg = "Couldn't save the volume: " + e.message; });
  }
  async svWriteAll(amp) {
    const value = svCfg.value; this.sv.busy = true;
    try {
      const [n0, live] = await amp.readCurrent();
      const view = [...live], storedNow = await this.storedPayload(n0, true);
      const a = decode(view), b = decode(storedNow); a.master = b.master;
      const hadEdits = JSON.stringify(a) !== JSON.stringify(b);
      view[MASTER_DATA] = value;
      const todo = [];
      for (let k = 0; k < 7; k++) if ((await this.storedPayload(k, true))[MASTER_DATA] !== value) todo.push(k);
      if (todo.length) {
        for (const k of todo) addBackup(k + 1, this.stored[k], "before the shared volume");
        for (const k of todo) {
          await amp.program(k); await amp.cc(MASTER_CC, value); await amp.save(k);
          const nw = await amp.readStored(k); this.stored[k] = nw;
          if (nw[MASTER_DATA] !== value) throw new AmpError(`preset ${k + 1} kept volume ${nw[MASTER_DATA]}`);
        }
        await amp.program(n0);
        if (hadEdits) await applyPayload(amp, view);
      } else if (live[MASTER_DATA] !== value) await amp.cc(MASTER_CC, value);
      this.sv.slot = n0;
      const t = new Date().toTimeString().slice(0, 5);
      this.sv.msg = todo.length ? `Saved into preset${todo.length > 1 ? "s" : ""} ${todo.map(k => k + 1).join(", ")} at ${t}.` : "All presets already had it.";
    } finally { this.sv.busy = false; }
  }
  async svConfigure(body) {
    const amp = this.ensure();
    if ("value" in body) svCfg.value = clamp(Math.round(+body.value), 0, 100);
    if ("on" in body) {
      if (body.on && !svCfg.on && !("value" in body)) svCfg.value = (await amp.readCurrent())[1][MASTER_DATA];
      svCfg.on = !!body.on;
    }
    this.svSave(true);
    if (svCfg.on) { clearTimeout(this.sv.timer); this.sv.timer = null; await this.svWriteAll(amp); }
    else { this.sv.slot = null; this.sv.msg = ""; }
    return this.svStatus();
  }

  // ---- compare A/B
  cmpStatus() {
    const c = this.cmp, left = c.on && c.mode === "auto" ? Math.max(0, c.interval - (now() - c.switchedAt)) : null;
    return { on: c.on, playing: c.playing, mode: c.mode, interval: c.interval, next_in: left == null ? null : Math.round(left * 10) / 10,
             slot: c.slot != null ? c.slot + 1 : null, a_slot: c.aSlot != null ? c.aSlot + 1 : null, a_sound: null };
  }
  async cmpStart(interval, aSlot) {
    const amp = this.ensure(), c = this.cmp;
    const [n0, live] = await amp.readCurrent();
    const a0 = aSlot ? +aSlot - 1 : n0, stored = await this.storedPayload(a0, true);
    if (same(live, stored)) throw new AmpError("Nothing to compare: the live sound is the same as A.");
    Object.assign(c, { a: stored, b: live, slot: n0, aSlot: a0, interval: clamp(+interval || 5, 2, 20), mode: "auto", on: true, playing: "B", switchedAt: now() });
    clearInterval(c.timer);
    c.timer = setInterval(() => {
      if (c.on && c.mode === "auto" && !c.going && now() - c.switchedAt >= c.interval)
        this.lock(() => this.cmpGo(c.playing === "B" ? "A" : "B")).catch(() => { c.on = false; clearInterval(c.timer); });
    }, 100);
  }
  async cmpGo(which) {
    const c = this.cmp;
    if (!c.on || which === c.playing) return;
    c.going = true;
    try {
      const amp = this.ensure();
      if ((await amp.readCurrent())[0] !== c.slot) { c.on = false; clearInterval(c.timer); throw new AmpError("Comparison stopped: the preset was changed on the amp."); }
      const [frm, to] = which === "A" ? [c.b, c.a] : [c.a, c.b];
      await applyDiff(amp, frm, to);
      c.playing = which; c.switchedAt = now();
    } finally { c.going = false; }
  }
  async cmpStop(keep = "B") {
    const c = this.cmp; if (!c.on) return;
    clearInterval(c.timer);
    try { await this.cmpGo(keep); } catch (e) {}
    c.on = false;
  }
  async compare(body) {
    if (body === undefined) return this.cmpStatus();
    const op = body.op, c = this.cmp;
    if (op === "start") await this.cmpStart(body.interval, body.a_slot);
    else if (op === "hold") { if (!c.on) throw new AmpError("Compare is not running."); c.mode = "hold"; await this.cmpGo(body.which); }
    else if (op === "auto") { if (body.interval) c.interval = clamp(+body.interval, 2, 20); c.mode = "auto"; c.switchedAt = now(); }
    else if (op === "stop") await this.cmpStop(body.keep || "B");
    return this.cmpStatus();
  }
}

// ---------------------------------------------------------------- tuner (phone microphone, YIN like tuner.py)
const STRINGS = [["6 (low E)", 40], ["5 (A)", 45], ["4 (D)", 50], ["3 (G)", 55], ["2 (B)", 59], ["1 (high E)", 64]];
const NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const tuner = {
  ctx: null, an: null, buf: null, stopTimer: null,
  async start() {
    clearTimeout(this.stopTimer);
    this.stopTimer = setTimeout(() => this.stop(), 8000);
    if (this.ctx) return;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    this.stream = stream;
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    const src = this.ctx.createMediaStreamSource(stream);
    this.an = this.ctx.createAnalyser(); this.an.fftSize = 4096; src.connect(this.an);
    this.buf = new Float32Array(this.an.fftSize);
  },
  stop() { try { this.stream.getTracks().forEach(t => t.stop()); this.ctx.close(); } catch (e) {} this.ctx = null; },
  yin(x, sr, fmin = 60, fmax = 1100, th = 0.12) {
    const tmin = Math.floor(sr / fmax), tmax = Math.min(Math.floor(sr / fmin), (x.length >> 1) - 1), W = x.length - tmax;
    const d = new Float32Array(tmax + 1);
    for (let tau = 1; tau <= tmax; tau++) { let s = 0; for (let i = 0; i < W; i++) { const v = x[i] - x[i + tau]; s += v * v; } d[tau] = s; }
    let run = 0, best = -1; const cm = new Float32Array(tmax + 1); cm[0] = 1;
    for (let tau = 1; tau <= tmax; tau++) { run += d[tau]; cm[tau] = d[tau] * tau / (run || 1); }
    for (let tau = tmin; tau <= tmax; tau++) if (cm[tau] < th) { while (tau + 1 <= tmax && cm[tau + 1] < cm[tau]) tau++; best = tau; break; }
    if (best < 0) return [0, 0];
    const a = cm[best - 1] || cm[best], b = cm[best], c = cm[best + 1] || cm[best], den = a + c - 2 * b;
    const t = den ? best + (a - c) / (2 * den) : best;
    return [sr / t, 1 - b];
  },
  async read() {
    await this.start();
    this.an.getFloatTimeDomainData(this.buf);
    let rms = 0; for (const v of this.buf) rms += v * v; rms = Math.sqrt(rms / this.buf.length);
    const level = 20 * Math.log10(rms + 1e-12);
    if (level < -55) return { active: true, signal: false, level, note: null };
    const [f, clarity] = this.yin(this.buf, this.ctx.sampleRate);
    if (!f || clarity < 0.8) return { active: true, signal: false, level, note: null };
    const midi = 69 + 12 * Math.log2(f / 440), near = Math.round(midi);
    const s = STRINGS.reduce((a, b) => Math.abs(midi - b[1]) < Math.abs(midi - a[1]) ? b : a);
    return { active: true, signal: true, level, clarity, freq: f, note: NOTES[((near % 12) + 12) % 12], octave: Math.floor(near / 12) - 1,
             cents: Math.round((midi - near) * 1000) / 10, string: Math.abs(midi - s[1]) < 3 ? s[0] : null,
             string_cents: Math.round((midi - s[1]) * 1000) / 10, string_note: s[0] };
  },
};

// ---------------------------------------------------------------- the api() the page calls
const CTL = new Ctl();
const PC_ONLY = "That needs the PC (it isn't part of Amp Room Go).";
async function api(path, body) {
  const route = path.split("?")[0];
  try {
    if (route === "tables") {
      await loadTables();
      return { blocks: BLOCKS, drums: T.drums, slots: Object.fromEntries(BLOCKS.map(b => [b, { items: SLOTS[b].items.map(i => ({
        name: i.name, category: i.category || null,
        params: i.params.map(p => ({ name: p.name, key: p.name.toLowerCase().replace(/ /g, ""), fmt: p.fmt })) })) }])) };
    }
    if (route === "tuner") { try { return await tuner.read(); } catch (e) { return { error: "Microphone: " + e.message }; } }
    if (["monitor", "micmix", "pcmode"].includes(route)) throw new AmpError(PC_ONLY);
    if (route === "status") return { released: CTL.released, ports: CTL.amp ? [CTL.amp.tr.name] : [] };
    if (route === "release") { if (CTL.amp) CTL.amp.tr.close(); CTL.amp = null; CTL.released = true; return { ok: true }; }
    if (route === "connect") { await CTL.connect(body && body.via || localStorage.getItem("ampgo.via") || (navigator.bluetooth ? "ble" : "usb")); return { ok: true }; }
    if (route === "compare" && body === undefined) return CTL.cmpStatus();
    return await CTL.lock(async () => {
      if (route === "state") return CTL.state();
      if (route === "presets") return CTL.presets(path.includes("refresh"));
      if (route === "compare") return CTL.compare(body);
      if (route === "sharedvol") return CTL.svConfigure(body || {});
      return CTL.act(route, body || {});
    });
  } catch (e) {
    const err = new Error(e.message || String(e)); err.released = !!e.released || CTL.released; throw err;
  }
}

// get ready before the Connect tap (Bluetooth's device picker needs the tap's "user gesture")
loadTables().catch(() => {});
// the PC's shared-volume setting, when the PC is reachable (never cached)
fetch("go-config.json", { cache: "no-store" }).then(r => r.ok ? r.json() : null).then(c => {
  // newest change wins: the PC's setting (file time) or one made on this phone
  if (c && c.sharedvol && (c.sharedvol.t || 0) >= +(localStorage.getItem(SVKEY + ".t") || 0)) { svCfg.on = !!c.sharedvol.on; svCfg.value = +c.sharedvol.value; CTL.svSave(); }
}).catch(() => {});

window.AMP_GO = { api, backups, ctl: CTL, decode: d => decode(d), BleTransport, loadTables,
  async loadBackup(i) {
    const b = backups()[i]; if (!b) return;
    await loadTables();
    const d = b.line.split(" ").map(x => parseInt(x, 16)).slice(7, -1);
    await CTL.lock(() => applyPayload(CTL.ensure(), d));
  } };
})();

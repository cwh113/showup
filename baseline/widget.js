// Baseline widget for Scriptable — paste into a new Scriptable script named "Baseline".
// Reads your private repo (cwh113/showup-data) with a GitHub token kept in the iPhone Keychain.
// Widget parameter (long-press the widget → Edit Widget → Parameter), optional:
//   Home Screen: rings (default) · routine
//   Lock Screen circle: routine (default) · water · training · fuel
// Tapping the widget opens Baseline.

const REPO = 'cwh113/showup-data';
const APP = 'https://cwh113.github.io/showup/baseline/';
const KEY = 'baseline_gh_token';
const C = {
  bg: Color.dynamic(new Color('#ffffff'), new Color('#000000')),
  t1: Color.dynamic(new Color('#0b0b0d'), new Color('#f5f5f7')),
  t2: Color.dynamic(new Color('#55555b'), new Color('#a1a1a6')),
  t3: Color.dynamic(new Color('#86868c'), new Color('#6e6e73')),
  rhythm: new Color('#5b8cff'), train: new Color('#34c27a'), fuel: new Color('#f0a92e'), water: new Color('#2fb4e6'),
  track: new Color('#8e8e93', 0.28)
};

/* ── token ── */
async function token() {
  if (Keychain.contains(KEY) && Keychain.get(KEY)) return Keychain.get(KEY);
  if (config.runsInWidget) return null;
  const a = new Alert();
  a.title = 'Baseline widget';
  a.message = 'Paste the same GitHub token you use in Baseline. It stays in this iPhone\'s Keychain.';
  a.addSecureTextField('github_pat_…', '');
  a.addAction('Save'); a.addCancelAction('Cancel');
  if (await a.presentAlert() === -1) return null;
  const t = a.textFieldValue(0).trim();
  if (t) Keychain.set(KEY, t);
  return t || null;
}

/* ── data (cached for offline) ── */
const fm = FileManager.local(), cachePath = fm.joinPath(fm.documentsDirectory(), 'baseline-widget-cache.json');
async function ghFile(tok, path) {
  const r = new Request(`https://api.github.com/repos/${REPO}/contents/${path}`);
  r.headers = { Authorization: 'Bearer ' + tok, Accept: 'application/vnd.github.raw', 'X-GitHub-Api-Version': '2022-11-28' };
  const s = await r.loadString();
  if (r.response.statusCode === 401) throw new Error('GitHub token rejected');
  if (r.response.statusCode !== 200) return null;
  return JSON.parse(s);
}
async function load(tok) {
  try {
    const [b, su, hl] = await Promise.all([ghFile(tok, 'baseline.json'), ghFile(tok, 'showup.json'), ghFile(tok, 'health.json')]);
    if (!b) throw new Error('baseline.json not found');
    const d = { b, su, hl, at: Date.now() };
    fm.writeString(cachePath, JSON.stringify(d));
    return d;
  } catch (e) {
    if (fm.fileExists(cachePath)) { const d = JSON.parse(fm.readString(cachePath)); d.stale = true; return d; }
    throw e;
  }
}

/* ── same math as the Baseline app ── */
const pad = n => String(n).padStart(2, '0');
const dkey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (k, n) => { const [y, m, d] = k.split('-').map(Number); return dkey(new Date(y, m - 1, d + n)); };
const hm = s => { const [h, m] = String(s).split(':').map(Number); return h * 60 + (m || 0); };
const nightMin = m => (m < 720 ? m + 1440 : m) - 720;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function model(D) {
  const S = D.b, cfg = S.cfg || {}, T = cfg.targets || { water: 3000, protein: 130, sessions: 3, onset: '21:00', wake: '05:00', wakeGrace: 30 };
  const now = new Date(), k = dkey(now), mins = now.getHours() * 60 + now.getMinutes();
  const log = (S.logs || {})[k] || { water: 0, protein: 0, checks: {} };
  const rday = (S.rdays || {})[k] || {};
  const hist = (D.su && D.su.history) || {};
  const sessionOn = d => !!(hist[d] && hist[d].done);
  const ws = addDays(k, -now.getDay());
  let sessions = 0; for (let i = 0; i < 7; i++) if (sessionOn(addDays(ws, i))) sessions++;
  // weighed today? (Baseline history, or straight from health.json)
  const weighed = !!(S.body && S.body[k] && S.body[k].w != null) || String((D.hl && D.hl.weight) || '').split(';').some(p => { const t = new Date(p.split('=')[0]); return !isNaN(t) && dkey(t) === k; });
  const o = S.oura && S.oura.day === k ? S.oura : null;
  const wakeOk = o ? o.wake <= nightMin(hm(T.wake)) + (T.wakeGrace || 30) : null;
  const auto = h => h.auto === 'showup' ? sessionOn(k) : h.auto === 'weigh' ? weighed : h.auto === 'wake' ? wakeOk === true : false;
  const habits = (S.routine && S.routine.habits) || cfg.routineDefaults || [];
  const done = h => rday[h.id] === true || auto(h);
  const linked = id => habits.filter(h => h.link === id);
  const chk = id => !!(log.checks || {})[id] || (linked(id).length > 0 && linked(id).every(done));
  const rDone = habits.filter(done).length;
  let rhythm = null;
  if (o) {
    const wakeOff = Math.max(0, Math.abs(o.wake - nightMin(hm(T.wake))) - (T.wakeGrace || 30)), onOff = Math.max(0, o.onset - nightMin(hm(T.onset)) - (T.wakeGrace || 30));
    rhythm = Math.round(clamp(100 - wakeOff * 0.45 - onOff * 0.35, 0, 100));
  }
  const fuel = Math.round(clamp(log.water / T.water, 0, 1) * 40 + clamp(log.protein / T.protein, 0, 1) * 40 + (chk('stack') ? 20 : 0));
  // next step (short version of the app's nudge)
  let next = 'On track. Keep it boring.';
  const cps = cfg.waterCheckpoints || [['10:00', 1000], ['15:00', 2000], ['19:00', 3000]];
  const clock = m => { const h = Math.floor(m / 60) % 24; return `${h % 12 || 12}${m % 60 ? ':' + pad(m % 60) : ''} ${h < 12 ? 'am' : 'pm'}`; };
  if (mins >= hm('19:00')) next = mins >= hm('20:15') ? 'In bed by 8:30 and read.' : 'Fluids off. Magnesium + journal.';
  else if (!chk('stack') && mins < hm('12:00')) next = 'Morning stack + shake still open.';
  else {
    const cp = cps.find(([tm, ml]) => mins < hm(tm) && log.water < ml);
    if (cp) next = `${((cp[1] - log.water) / 1000).toFixed(1)} L to ${cp[1] / 1000} L by ${clock(hm(cp[0]))}`;
    else if (!chk('lunch') && mins >= hm('11:15') && mins < hm('14:00')) next = 'Lunch block: leftovers or Chipotle.';
    else if (sessions < T.sessions && T.sessions - sessions >= 7 - now.getDay()) next = `${T.sessions - sessions} Show Up session${T.sessions - sessions > 1 ? 's' : ''} left this week.`;
  }
  // next routine habit not done, in the current part of the day
  const sec = mins < hm('11:00') ? 'morning' : mins < hm('17:00') ? 'midday' : 'evening';
  const upNext = habits.find(h => h.section === sec && !done(h) && rday[h.id] !== 'skipped') || habits.find(h => !done(h) && rday[h.id] !== 'skipped');
  return { T, log, sessions, rhythm, fuel, rDone, rTotal: habits.length, next, upNext, stale: D.stale, o };
}

/* ── drawing ── */
function arcPath(cx, cy, r, from, to) {
  const p = new Path(), steps = Math.max(2, Math.ceil((to - from) / (Math.PI / 60)));
  for (let i = 0; i <= steps; i++) {
    const a = from + (to - from) * i / steps, pt = new Point(cx + r * Math.cos(a), cy + r * Math.sin(a));
    i ? p.addLine(pt) : p.move(pt);
  }
  return p;
}
// rings: [{p:0..1, color}], outermost first
function ringsImage(rings, size, lw, gap) {
  const ctx = new DrawContext(); ctx.size = new Size(size, size); ctx.opaque = false; ctx.respectScreenScale = true;
  const c = size / 2, start = -Math.PI / 2;
  rings.forEach((rg, i) => {
    const r = c - lw / 2 - i * (lw + gap);
    ctx.setLineWidth(lw);
    ctx.setStrokeColor(C.track); ctx.addPath(arcPath(c, c, r, 0, Math.PI * 2)); ctx.strokePath();
    const p = clamp(rg.p || 0, 0, 1);
    if (p > 0) {
      const end = start + Math.PI * 2 * Math.min(p, 0.999);
      ctx.setStrokeColor(rg.color); ctx.addPath(arcPath(c, c, r, start, end)); ctx.strokePath();
      ctx.setFillColor(rg.color);
      [start, end].forEach(a => { const x = c + r * Math.cos(a), y = c + r * Math.sin(a); ctx.fillEllipse(new Rect(x - lw / 2, y - lw / 2, lw, lw)); });
    }
  });
  return ctx.getImage();
}
const t = (stack, s, size, color, weight) => {
  const x = stack.addText(String(s));
  x.font = weight === 'bold' ? Font.boldSystemFont(size) : weight === 'semi' ? Font.semiboldSystemFont(size) : weight === 'light' ? Font.lightSystemFont(size) : Font.systemFont(size);
  x.textColor = color || C.t1; x.lineLimit = 1; x.minimumScaleFactor = 0.7;
  return x;
};
function bar(stack, p, color, w, h) {
  const ctx = new DrawContext(); ctx.size = new Size(w, h); ctx.opaque = false; ctx.respectScreenScale = true;
  const pth = r => { const q = new Path(); q.addRoundedRect(r, h / 2, h / 2); return q; };
  ctx.setFillColor(C.track); ctx.addPath(pth(new Rect(0, 0, w, h))); ctx.fillPath();
  const fw = Math.max(p > 0 ? h : 0, w * clamp(p, 0, 1));
  if (fw > 0) { ctx.setFillColor(color); ctx.addPath(pth(new Rect(0, 0, fw, h))); ctx.fillPath(); }
  const img = stack.addImage(ctx.getImage()); img.imageSize = new Size(w, h);
}
const ringsFor = m => [
  { p: m.rhythm == null ? 0 : m.rhythm / 100, color: C.rhythm },
  { p: m.sessions / m.T.sessions, color: C.train },
  { p: m.fuel / 100, color: C.fuel }
];
function statRow(stack, label, value, color) {
  const r = stack.addStack(); r.centerAlignContent();
  const dot = r.addStack(); dot.size = new Size(7, 7); dot.cornerRadius = 3.5; dot.backgroundColor = color;
  r.addSpacer(6); t(r, label, 12, C.t2); r.addSpacer(); t(r, value, 13, C.t1, 'semi');
}

/* ── widgets ── */
function home(m, fam, param) {
  const w = new ListWidget(); w.backgroundColor = C.bg; w.url = APP + (param === 'routine' ? '?tab=routine' : '');
  w.refreshAfterDate = new Date(Date.now() + 15 * 60e3);
  const rs = ringsFor(m);
  if (fam === 'small') {
    w.setPadding(12, 12, 12, 12);
    if (param === 'routine') {
      t(w, 'ROUTINE', 10, C.t3, 'semi'); w.addSpacer(4);
      const top = w.addStack(); t(top, m.rDone, 34, C.t1, 'light'); t(top, ` / ${m.rTotal}`, 14, C.t2);
      w.addSpacer(6); bar(w, m.rTotal ? m.rDone / m.rTotal : 0, C.t1, 130, 6); w.addSpacer(8);
      if (m.upNext) { t(w, 'Next', 10, C.t3); const x = t(w, m.upNext.title, 12, C.t1, 'semi'); x.lineLimit = 2; }
      w.addSpacer();
      return w;
    }
    const row = w.addStack(); row.addSpacer();
    const img = row.addImage(ringsImage(rs, 200, 18, 5)); img.imageSize = new Size(86, 86); row.addSpacer();
    w.addSpacer(8);
    const nums = w.addStack(); nums.centerAlignContent();
    [[m.rhythm == null ? '–' : m.rhythm, C.rhythm], [`${m.sessions}/${m.T.sessions}`, C.train], [m.fuel, C.fuel]].forEach(([v, c], i) => { if (i) nums.addSpacer(); t(nums, v, 14, c, 'semi'); });
    w.addSpacer(4);
    const r2 = w.addStack(); t(r2, 'Routine', 11, C.t3); r2.addSpacer(); t(r2, `${m.rDone}/${m.rTotal}`, 11, C.t2, 'semi');
    return w;
  }
  // medium / large
  w.setPadding(14, 16, 14, 16);
  const top = w.addStack(); top.centerAlignContent();
  const img = top.addImage(ringsImage(rs, 240, 20, 6)); img.imageSize = new Size(fam === 'large' ? 120 : 104, fam === 'large' ? 120 : 104);
  top.addSpacer(16);
  const col = top.addStack(); col.layoutVertically();
  statRow(col, 'Rhythm', m.rhythm == null ? '–' : m.rhythm, C.rhythm); col.addSpacer(5);
  statRow(col, 'Training', `${m.sessions}/${m.T.sessions}`, C.train); col.addSpacer(5);
  statRow(col, 'Fuel', m.fuel, C.fuel); col.addSpacer(5);
  statRow(col, 'Routine', `${m.rDone}/${m.rTotal}`, C.t1);
  w.addSpacer(10);
  const n = t(w, m.next, 12.5, C.t2); n.lineLimit = 2;
  if (fam === 'large') {
    w.addSpacer(14);
    [['Water', `${(m.log.water / 1000).toFixed(2)} / ${m.T.water / 1000} L`, m.log.water / m.T.water, C.water], ['Protein', `${m.log.protein} / ${m.T.protein} g`, m.log.protein / m.T.protein, C.fuel], ['Routine', `${m.rDone} / ${m.rTotal}`, m.rTotal ? m.rDone / m.rTotal : 0, C.t1]].forEach(([l, v, p, c]) => {
      const r = w.addStack(); t(r, l, 12, C.t2); r.addSpacer(); t(r, v, 12, C.t1, 'semi');
      w.addSpacer(5); bar(w, p, c, 296, 6); w.addSpacer(12);
    });
    if (m.upNext) { const r = w.addStack(); t(r, 'Up next  ', 12, C.t3); const x = t(r, m.upNext.title, 12, C.t1, 'semi'); x.lineLimit = 1; }
    if (m.o) { w.addSpacer(8); const f = x => { const mm = (x + 720) % 1440, h = Math.floor(mm / 60); return `${h % 12 || 12}:${pad(Math.round(mm % 60) % 60)} ${h < 12 ? 'am' : 'pm'}`; }; t(w, `Last night: asleep ${f(m.o.onset)} · up ${f(m.o.wake)}${m.o.readiness ? ' · readiness ' + m.o.readiness : ''}`, 11, C.t3); }
  }
  w.addSpacer();
  if (m.stale) t(w, 'Offline: showing last saved data', 9, C.t3);
  return w;
}
function lock(m, fam, param) {
  const w = new ListWidget(); w.url = APP + (param === 'routine' || !param ? '?tab=routine' : '');
  w.refreshAfterDate = new Date(Date.now() + 15 * 60e3);
  const white = Color.white();
  if (fam === 'accessoryInline') { t(w, `Routine ${m.rDone}/${m.rTotal} · ${(m.log.water / 1000).toFixed(1)} L · ${m.sessions}/${m.T.sessions} wk`, 12, white); return w; }
  if (fam === 'accessoryCircular') {
    const map = { water: [m.log.water / m.T.water, (m.log.water / 1000).toFixed(1), 'L'], training: [m.sessions / m.T.sessions, `${m.sessions}/${m.T.sessions}`, 'wk'], fuel: [m.fuel / 100, m.fuel, 'fuel'] };
    const [p, v, l] = map[param] || [m.rTotal ? m.rDone / m.rTotal : 0, m.rDone, `/${m.rTotal}`];
    w.backgroundImage = ringsImage([{ p, color: white }], 120, 11, 0);
    w.addSpacer(); const a = w.addStack(); a.addSpacer(); t(a, v, 16, white, 'semi'); a.addSpacer();
    const b = w.addStack(); b.addSpacer(); t(b, l, 9, white); b.addSpacer(); w.addSpacer();
    return w;
  }
  // accessoryRectangular
  t(w, `Routine ${m.rDone}/${m.rTotal}`, 14, white, 'semi');
  t(w, `Water ${(m.log.water / 1000).toFixed(1)} L · Protein ${m.log.protein} g`, 12, white);
  t(w, `Show Up ${m.sessions}/${m.T.sessions}${m.rhythm != null ? ' · Rhythm ' + m.rhythm : ''}`, 12, white);
  return w;
}
function message(text) {
  const w = new ListWidget(); w.backgroundColor = C.bg; w.url = APP;
  t(w, 'Baseline', 13, C.t1, 'semi'); w.addSpacer(4); const x = t(w, text, 11, C.t2); x.lineLimit = 4;
  return w;
}

/* ── run ── */
const fam = config.widgetFamily || 'medium', param = (args.widgetParameter || '').trim().toLowerCase();
let widget;
const tok = await token();
if (!tok) widget = message('Open Scriptable and run this script once to add your GitHub token.');
else {
  try { const m = model(await load(tok)); widget = fam.startsWith('accessory') ? lock(m, fam, param) : home(m, fam, param); }
  catch (e) {
    if (/token/.test(e.message) && !config.runsInWidget) Keychain.remove(KEY);
    widget = message(e.message);
  }
}
if (config.runsInWidget) Script.setWidget(widget);
else await widget.presentMedium();
Script.complete();

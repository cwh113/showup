// Show Up / Baseline relay (Cloudflare Worker, free tier).
//
// 1. Oura relay: Oura's API doesn't allow calls from web pages, so this passes them through.
//    It stores nothing: your sign-in key goes phone → here → Oura and back.
// 2. Baseline push notifications: every 15 minutes (Cron Trigger) it reads your private repo
//    and sends a nudge only when you're behind (water, morning stack, lunch, bedtime, Show Up,
//    weigh-ins, new PRs). Each nudge is sent at most once a day.
//
// Setup (Cloudflare dashboard → this Worker):
//   • Bindings → KV namespace, variable name PUSH        (stores your phone's push address + keys)
//   • Variables and Secrets → Secret GH_TOKEN             (same GitHub token as Baseline)
//   • Triggers → Cron Triggers → */15 * * * *
// Nothing personal is in this file.

const ALLOWED_ORIGIN = 'https://cwh113.github.io';
const REPO = 'cwh113/showup-data';
const APP_URL = 'https://cwh113.github.io/showup/baseline/';
const TZ = 'America/Chicago';

export default {
  async fetch(req, env, ctx) {
    const cors = {
      'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Max-Age': '86400',
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const url = new URL(req.url);

    // ── Oura relay (unchanged) ──
    if (req.method === 'GET' && url.pathname.startsWith('/v2/usercollection/')) {
      const r = await fetch('https://api.ouraring.com' + url.pathname + url.search, {
        headers: { Authorization: req.headers.get('Authorization') || '' },
      });
      return new Response(r.body, { status: r.status, headers: { ...cors, 'Content-Type': 'application/json' } });
    }

    // ── NFC tag taps (an iPhone Shortcuts NFC automation calls /tap?tag=creatine) ──
    if (url.pathname === '/tap') {
      const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
      try {
        const auth = req.headers.get('Authorization');
        if (!(await isOwner(auth))) return json({ ok: false, msg: 'Not authorized. Check the token in the shortcut.' }, 401);
        let tag = url.searchParams.get('tag');
        if (!tag && req.method === 'POST') tag = ((await req.json().catch(() => ({}))) || {}).tag;
        return json(await recordTap(auth.slice(7), tag));
      } catch (e) { return json({ ok: false, msg: String(e && e.message || e) }, 500); }
    }

    // ── Push ──
    if (url.pathname.startsWith('/push/')) {
      const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
      if (!env.PUSH) return json({ error: 'KV binding PUSH is missing. Add it under Settings → Bindings.' }, 500);
      try {
        if (url.pathname === '/push/vapid') return json({ publicKey: (await vapidKeys(env)).publicKey });
        // Everything else must come from you: prove it with the GitHub token that can read your private repo.
        if (!(await isOwner(req.headers.get('Authorization')))) return json({ error: 'Not authorized' }, 401);
        if (url.pathname === '/push/subscribe' && req.method === 'POST') {
          const { subscription } = await req.json();
          if (!subscription || !subscription.endpoint) return json({ error: 'No subscription' }, 400);
          const subs = (await env.PUSH.get('subs', 'json')) || [];
          await env.PUSH.put('subs', JSON.stringify([...subs.filter(s => s.endpoint !== subscription.endpoint), subscription]));
          return json({ ok: true, devices: subs.length + 1 });
        }
        if (url.pathname === '/push/unsubscribe' && req.method === 'POST') {
          const { endpoint } = await req.json();
          const subs = ((await env.PUSH.get('subs', 'json')) || []).filter(s => s.endpoint !== endpoint);
          await env.PUSH.put('subs', JSON.stringify(subs));
          return json({ ok: true, devices: subs.length });
        }
        if (url.pathname === '/push/test' && req.method === 'POST') {
          const n = await broadcast(env, { title: 'Baseline', body: 'Notifications are on. You\'ll only hear from me when you\'re behind.', tag: 'test' });
          return json({ ok: true, sent: n });
        }
        if (url.pathname === '/push/status') {
          const subs = (await env.PUSH.get('subs', 'json')) || [];
          return json({ devices: subs.length, lastRun: await env.PUSH.get('lastRun'), lastSent: await env.PUSH.get('lastSent', 'json'), ghToken: !!env.GH_TOKEN });
        }
        if (url.pathname === '/push/run' && req.method === 'POST') return json(await runRules(env, true));
      } catch (e) { return json({ error: String(e && e.message || e) }, 500); }
      return json({ error: 'Unknown' }, 404);
    }
    return new Response('Show Up / Baseline relay is running.', { status: 200, headers: cors });
  },

  async scheduled(event, env, ctx) {
    if (env.PUSH && env.GH_TOKEN) ctx.waitUntil(runRules(env, false));
  },
};

// Paused habits, and paused items inside a habit, are ignored by taps and nudges.
function activeHabits(S) {
  const all = (S.routine && S.routine.habits) || (S.cfg && S.cfg.routineDefaults) || [];
  return all.filter(h => !h.paused).map(h => h.items && h.items.some(i => i.paused) ? Object.assign({}, h, { items: h.items.filter(i => !i.paused) }) : h);
}

/* ═════════════ rules: what to nudge about, and when ═════════════ */
const pad = n => String(n).padStart(2, '0');
const hm = s => { const [h, m] = String(s).split(':').map(Number); return h * 60 + (m || 0); };
const addDays = (k, n) => { const d = new Date(k + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const clock = m => { const h = Math.floor(m / 60) % 24, mm = m % 60; return `${h % 12 || 12}${mm ? ':' + pad(mm) : ''} ${h < 12 ? 'am' : 'pm'}`; };
function localNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' })
    .formatToParts(new Date()).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute, dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}
async function gh(path, token) {
  const r = await fetch(`https://api.github.com/repos/${REPO}/contents/${path}`, {
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github.raw', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'baseline-relay' },
  });
  return r.ok ? r.json() : null;
}
async function isOwner(auth) {
  if (!auth || !/^Bearer .+/.test(auth)) return false;
  const r = await fetch(`https://api.github.com/repos/${REPO}`, { headers: { Authorization: auth, Accept: 'application/vnd.github+json', 'User-Agent': 'baseline-relay' } });
  return r.ok;
}

/* ═════════════ NFC tags: tap → taps.json (Baseline applies them to the routine when it opens) ═════════════ */
// A habit or an item carries tag: 'creatine'. One tag can sit on several habits (brushing teeth morning,
// midday and evening); the tap goes to the open one whose part of the day it is.
// Optional on each target: tagTime '4:00-9:00' (its own hours instead of the section's; may wrap past midnight),
// tagLabel (what the notification says), tagOnce (either/or: once any target is done, later taps say "already").
const TAP_WIN = { morning: [240, 690], midday: [630, 1020], evening: [990, 1680] }; // minutes; evening runs to 4 am
const normTag = s => String(s || '').trim().toLowerCase();
function tapTargets(S, tag) {
  const habits = activeHabits(S), out = [];
  habits.forEach(h => { if (normTag(h.tag) === tag) out.push({ h }); (h.items || []).forEach(i => { if (normTag(i.tag) === tag) out.push({ h, i }); }); });
  return out;
}
function tapDone(rday, c) {
  const on = rday[c.h.id + '__items'] || {};
  if (c.i) return (!!on[c.i.id] && on[c.i.id] !== 'skipped') || (rday[c.h.id] === true && !Object.keys(on).length);
  return rday[c.h.id] === true;
}
// Writes one resolved tap into a day (same shape as checking it in the app). Returns false if it was already done.
function applyTap(S, t) {
  const h = ((S.routine && S.routine.habits) || []).find(x => x.id === t.habit); if (!h) return false;
  if ((((S.rdays || {})[t.day] || {}).t || 0) >= Date.parse(t.at)) return false; // Baseline already saw this day after the tap
  const d = Object.assign({}, (S.rdays || {})[t.day] || {}), c = { h, i: t.item ? (h.items || []).find(i => i.id === t.item) : null };
  if (t.item && !c.i) return false;
  if (tapDone(d, c)) return false;
  if (d[h.id] === 'skipped') { delete d[h.id]; delete d[h.id + '__reason']; }
  if (c.i) {
    const on = Object.assign({}, d[h.id + '__items'] || {}); on[c.i.id] = t.at; d[h.id + '__items'] = on;
    if (h.items.every(i => on[i.id] && on[i.id] !== 'skipped') && d[h.id] !== true) { d[h.id] = true; d[h.id + '__ts'] = t.at; }
  } else {
    d[h.id] = true; d[h.id + '__ts'] = t.at;
    if (h.items && h.items.length) { const on = Object.assign({}, d[h.id + '__items'] || {}); h.items.forEach(i => { if (!on[i.id]) on[i.id] = t.at; }); d[h.id + '__items'] = on; }
  }
  d.t = Date.parse(t.at); S.rdays = Object.assign({}, S.rdays, { [t.day]: d });
  return true;
}
const tmin = s => { const [h, m] = String(s).trim().split(':').map(Number); return h * 60 + (m || 0); };
function tapWin(x) {
  const t = (x.i && x.i.tagTime) || (!x.i && x.h.tagTime);
  if (t && /^\s*\d{1,2}(:\d{2})?\s*-\s*\d{1,2}(:\d{2})?\s*$/.test(t)) { let [a, b] = t.split('-').map(tmin); if (a < 240) a += 1440; if (b <= a) b += 1440; return [a, b]; }
  return TAP_WIN[x.h.section] || [0, 1680];
}
function resolveTap(S, tag, now, atIso) {
  let day = now.day, m = now.min;
  if (m < 240) { day = addDays(day, -1); m += 1440; } // 12–4 am still counts as last night
  const c = tapTargets(S, tag);
  if (!c.length) return { ok: false, msg: `No habit has the tag “${tag}” yet. Add it in Baseline → Routine → Edit.` };
  const rday = (S.rdays || {})[day] || {}, open = c.filter(x => !tapDone(rday, x));
  const label = x => (x.i ? x.i.tagLabel : x.h.tagLabel) || (x.i ? x.i.name : x.h.title), when = clock(m % 1440);
  const doneOne = c.find(x => !open.includes(x));
  if (!open.length || (doneOne && c.some(x => x.i ? x.i.tagOnce : x.h.tagOnce))) return { ok: true, already: true, msg: `Already logged today: ${label(doneOne || c[0])}` };
  const inWin = open.filter(x => { const w = tapWin(x); return m >= w[0] && m < w[1]; });
  const pick = inWin[0] || open.filter(x => tapWin(x)[0] <= m).pop(); // never a later part of the day (a double tap mustn't log midday's)
  if (!pick) return { ok: true, already: true, msg: `Already logged: ${label(c.find(x => !open.includes(x)) || c[0])}` };
  return { ok: true, msg: `✓ ${label(pick)} · ${when}`, tap: { id: atIso + '-' + tag, tag, at: atIso, day, habit: pick.h.id, item: pick.i ? pick.i.id : undefined, label: label(pick) } };
}
const unb64 = s => new TextDecoder().decode(Uint8Array.from(atob(String(s).replace(/\s/g, '')), c => c.charCodeAt(0)));
const b64utf8 = s => { const b = new TextEncoder().encode(s); let o = ''; for (let i = 0; i < b.length; i += 0x8000) o += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(o); };
async function ghFile(path, token) {
  const r = await fetch(`https://api.github.com/repos/${REPO}/contents/${path}`, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'baseline-relay' } });
  if (r.status === 404) return { sha: null, data: null };
  if (!r.ok) throw new Error('GitHub ' + r.status + ' reading ' + path);
  const j = await r.json(); return { sha: j.sha, data: JSON.parse(unb64(j.content || '')) };
}
async function recordTap(token, rawTag) {
  const tag = normTag(rawTag); if (!tag) return { ok: false, msg: 'No tag given. The URL should end with ?tag=creatine' };
  for (let attempt = 0; attempt < 2; attempt++) {
    const [{ data: S }, tf] = await Promise.all([ghFile('baseline.json', token), ghFile('taps.json', token)]);
    if (!S) return { ok: false, msg: 'Could not read baseline.json.' };
    const taps = (tf.data && tf.data.taps) || [];
    taps.forEach(t => applyTap(S, t)); // taps Baseline hasn't picked up yet still count
    const res = resolveTap(S, tag, localNow(), new Date().toISOString());
    if (!res.tap) return res;
    const body = JSON.stringify({ taps: [...taps, res.tap].slice(-300) }, null, 1);
    const r = await fetch(`https://api.github.com/repos/${REPO}/contents/taps.json`, { method: 'PUT',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'baseline-relay', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Tap: ' + tag, content: b64utf8(body), sha: tf.sha || undefined }) });
    if (r.ok) return { ok: true, msg: res.msg, habit: res.tap.habit, item: res.tap.item };
    if (r.status !== 409 && r.status !== 422) return { ok: false, msg: 'GitHub ' + r.status + ' saving the tap.' };
  }
  return { ok: false, msg: 'Two taps at once. Tap again.' };
}

// Pure function: given your data and the local time, which nudges are due?
function dueNudges(S, su, health, now) {
  const cfg = S.cfg || {}, t = cfg.targets || {}, k = now.day, m = now.min, on = Object.assign({}, S.notify || {});
  const allowed = id => on[id] !== false;
  const log = (S.logs || {})[k] || { water: 0, checks: {} };
  const rday = (S.rdays || {})[k] || {};
  const habits = activeHabits(S);
  const hist = (su && su.history) || {}, sessionOn = d => !!(hist[d] && hist[d].done);
  const body = Object.assign({}, S.body || {});
  // weigh-ins straight from health.json too, so a new reading counts before Baseline is opened
  String((health && health.samples) || '').split(';').forEach(e => {
    if (!/^\s*weight/i.test(e)) return;
    const ds = e.slice(e.indexOf('|') + 1, e.lastIndexOf('=')).trim(), md = ds.match(/^([A-Za-z]{3})[a-z]* (\d{1,2}), (\d{4})/);
    const day = md ? `${md[3]}-${pad(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(md[1]) + 1)}-${pad(md[2])}` : ds.slice(0, 10);
    body[day] = Object.assign({}, body[day], { w: 1 });
  });
  const hk = Object.assign({}, S.hk || {}), fresh = {}; // other Health types logged per day (e.g. biotin from the Multivitamin shortcut)
  String((health && health.samples) || '').split(';').forEach(e => {
    const bar = e.indexOf('|'); if (bar < 0) return; const type = e.slice(0, bar).trim().toLowerCase(); if (/weight|fat|lean/.test(type)) return;
    const ds = e.slice(bar + 1, e.lastIndexOf('=')).trim(), md = ds.match(/^([A-Za-z]{3})[a-z]* (\d{1,2}), (\d{4})/);
    const day = md ? `${md[3]}-${pad(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(md[1]) + 1)}-${pad(md[2])}` : ds.slice(0, 10);
    const v = parseFloat(e.slice(e.lastIndexOf('=') + 1).replace(/,/g, '')); ((fresh[day] = fresh[day] || {})[type] = fresh[day][type] || []).push(v);
  });
  for (const day in fresh) hk[day] = Object.assign({}, hk[day], fresh[day]); // health.json replaces what Baseline saved for those days (no double counting)
  // water = taps in Baseline + water logged in Health (≤ 80 means fl oz)
  const water = (log.water || 0) + [].concat((hk[k] && hk[k].water) || []).reduce((a, x) => a + (x < 5 ? x * 1000 : x <= 80 ? x * 29.5735 : x), 0); // L, fl oz or mL
  // "Magnesium 240" → an entry within ±10% of 240 that day (so the multivitamin's magnesium doesn't count); "Biotin" → any entry
  const healthMatch = rule => {
    const mm = String(rule || '').trim().match(/^(.*?)(?:\s+([\d.,]+)\s*(?:mcg|mg|g|iu|µg)?)?$/i); if (!mm || !mm[1]) return false;
    let vals = hk[k] && hk[k][mm[1].trim().toLowerCase()]; if (vals == null) return false; if (!Array.isArray(vals)) vals = [vals];
    if (!mm[2]) return vals.length > 0; const want = parseFloat(mm[2].replace(/,/g, '')); return vals.some(v => Math.abs(v - want) <= Math.max(0.1 * want, 0.5));
  };
  const itemAuto = i => !!(i.healthType && healthMatch(i.healthType));
  const autoDone = h => h.auto === 'showup' ? sessionOn(k) : h.auto === 'weigh' ? !!(body[k] && body[k].w != null) : h.auto === 'health' ? healthMatch(h.healthType)
    : !!(h.items && h.items.some(itemAuto) && h.items.every(i => (rday[h.id + '__items'] || {})[i.id] || itemAuto(i)));
  const done = h => rday[h.id] === true || autoDone(h);
  const open = h => !done(h) && rday[h.id] !== 'skipped';
  const linked = id => habits.filter(h => h.link === id);
  const chk = id => !!(log.checks || {})[id] || (linked(id).length > 0 && linked(id).every(h => done(h) || rday[h.id] === 'skipped'));
  const cps = cfg.waterCheckpoints || [['10:00', 1000], ['15:00', 2000], ['19:00', 3000]];
  const out = [], add = (id, title, body, from, to) => { if (allowed(id.replace(/\d+$/, '')) && m >= from && m < to) out.push({ id, title, body }); };

  // Morning stack
  const stack = habits.find(h => h.link === 'stack' && h.items && h.items.length) || habits.find(h => h.link === 'stack');
  if (stack && !chk('stack')) {
    const taken = rday[stack.id + '__items'] || {}, left = done(stack) ? [] : (stack.items || []).filter(i => !taken[i.id] && !itemAuto(i)).map(i => i.name);
    add('stack', 'Morning stack', left.length ? `Still to take: ${left.slice(0, 5).join(', ')}${left.length > 5 ? '…' : ''}` : 'Morning stack + shake still open.', hm('08:30'), hm('11:00'));
  }
  // Water checkpoints (the last one becomes a "before the 7 pm cutoff" warning)
  cps.forEach(([tm, ml], i) => {
    const last = i === cps.length - 1, at = last ? hm(tm) - 45 : hm(tm);
    if (water < (last ? ml - 400 : ml)) add('water' + i, 'Water', last ? `${((ml - water) / 1000).toFixed(1)} L to go before the ${clock(hm(tm))} fluid cutoff.` : `${(water / 1000).toFixed(1)} L so far. Aim for ${ml / 1000} L by ${clock(hm(tm))}.`, at, at + 90);
  });
  // Multivitamin with dinner
  const multi = linked('multi');
  if (multi.length && !chk('multi')) add('multi', 'Multivitamin', 'Take your multivitamin with dinner. Logging it in your Multivitamin shortcut checks it off.', hm('18:30'), hm('19:45'));
  // Last night's evening habits not logged (phone was put away) → catch up in the morning
  const yk = addDays(k, -1), yday = (S.rdays || {})[yk] || {};
  const missed = habits.filter(h => h.section === 'evening' && yday[h.id] !== true && yday[h.id] !== 'skipped');
  if (missed.length >= 2) add('catchup', 'Catch up on last night', `${missed.length} evening habits not logged. Open Baseline and tap Catch up.`, hm('06:45'), hm('09:00'));
  // Lunch (weekdays)
  if (now.dow >= 1 && now.dow <= 5 && linked('lunch').length && !chk('lunch')) add('lunch', 'Lunch', 'Lunch block: leftovers, a Chipotle bowl with double meat, or the desk-drawer shake.', hm('12:15'), hm('14:00'));
  // Bedtime
  const bed = hm(t.bed || '20:30'), eve = habits.filter(h => h.section === 'evening' && open(h));
  if (eve.length) add('bed', `Lights out in ${Math.max(5, bed - m)} min`, `Still open: ${eve.slice(0, 4).map(h => h.title).join(' · ')}`, hm('19:55'), bed);
  // Show Up pace (weeks run Sun–Sat)
  const ws = addDays(k, -now.dow); let sess = 0; for (let i = 0; i < 7; i++) if (sessionOn(addDays(ws, i))) sess++;
  const need = (t.sessions || 3) - sess, daysLeft = 7 - now.dow;
  if (need > 0 && need >= daysLeft && !sessionOn(k)) add('showup', 'Show Up', `${need} session${need > 1 ? 's' : ''} left this week and ${daysLeft} day${daysLeft > 1 ? 's' : ''} to do ${need > 1 ? 'them' : 'it'}. The 5-minute version counts.`, hm('05:15'), hm('07:30'));
  // Weigh-in gap
  let gap = 0; while (gap < 30 && !(body[addDays(k, -gap)] && body[addDays(k, -gap)].w != null)) gap++;
  if (gap >= 3 && gap < 30) add('weigh', 'Weigh-in', `No Wyze weigh-in for ${gap} days. Step on the scale tomorrow morning, then open the Wyze app.`, hm('09:00'), hm('11:00'));
  // New PR in today's Show Up session (estimated 1-rep max, same math as the dashboard)
  if (sessionOn(k) && hist[k].log) {
    const best = {};
    Object.keys(hist).filter(d => d < k && hist[d].done && hist[d].log).forEach(d => (hist[d].log.entries || []).forEach(e => {
      if (!e.ex || !e.sets || e.extra) return; const v = Math.max(...e.sets.map(x => x.w ? x.w * (1 + (x.r || 0) / 30) : (x.r || 0))); best[e.ex] = Math.max(best[e.ex] || 0, v);
    }));
    const prs = (hist[k].log.entries || []).filter(e => e.ex && e.sets && !e.extra && best[e.ex] > 0).map(e => {
      const top = e.sets.reduce((a, x) => (x.w ? x.w * (1 + (x.r || 0) / 30) : x.r || 0) > (a.w ? a.w * (1 + (a.r || 0) / 30) : a.r || 0) ? x : a, e.sets[0]);
      const v = top.w ? top.w * (1 + (top.r || 0) / 30) : top.r || 0; return v > best[e.ex] ? `${e.name} ${top.w ? top.w + ' lb × ' + top.r : top.r}` : null;
    }).filter(Boolean);
    if (prs.length) add('pr', 'New PR 🎉', prs.slice(0, 3).join(' · '), 0, 24 * 60);
  }
  return out;
}

async function runRules(env, force) {
  const now = localNow();
  await env.PUSH.put('lastRun', new Date().toISOString());
  const [S, su, hl] = await Promise.all([gh('baseline.json', env.GH_TOKEN), gh('showup.json', env.GH_TOKEN), gh('health.json', env.GH_TOKEN)]);
  if (!S) return { error: 'Could not read baseline.json. Check the GH_TOKEN secret.' };
  const tp = await gh('taps.json', env.GH_TOKEN); ((tp && tp.taps) || []).forEach(t => applyTap(S, t)); // NFC taps not yet picked up by Baseline
  const due = dueNudges(S, su, hl, now), sent = [];
  for (const n of due) {
    const key = `sent:${now.day}:${n.id}`;
    if (!force && await env.PUSH.get(key)) continue;
    await broadcast(env, { title: n.title, body: n.body, tag: n.id, url: APP_URL });
    await env.PUSH.put(key, '1', { expirationTtl: 2 * 86400 });
    sent.push(n.id);
  }
  if (sent.length) await env.PUSH.put('lastSent', JSON.stringify({ at: new Date().toISOString(), ids: sent }));
  return { now, due: due.map(d => d.id), sent };
}

/* ═════════════ Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID), no libraries ═════════════ */
const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const concat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; a.forEach(x => { o.set(x, i); i += x.length; }); return o; };

async function vapidKeys(env) {
  const have = await env.PUSH.get('vapid', 'json'); if (have) return have;
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const v = { publicKey: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)), privateJwk: await crypto.subtle.exportKey('jwk', kp.privateKey) };
  await env.PUSH.put('vapid', JSON.stringify(v));
  return v;
}
async function vapidAuth(endpoint, v) {
  const aud = new URL(endpoint).origin;
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'https://cwh113.github.io/showup/baseline/' })));
  const key = await crypto.subtle.importKey('jwk', v.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + body)); // raw r||s, as JWT wants
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${v.publicKey}`;
}
const hkdf = async (salt, ikm, info, len) => new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info },
  await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), len * 8));
async function encryptPayload(sub, payload) {
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(auth, shared, concat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(enc.encode(JSON.stringify(payload)), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // record size 4096
  return concat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}
async function sendPush(sub, payload, v) {
  return fetch(sub.endpoint, {
    method: 'POST',
    headers: { Authorization: await vapidAuth(sub.endpoint, v), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '3600', Urgency: 'normal' },
    body: await encryptPayload(sub, payload),
  });
}
async function broadcast(env, payload) {
  const v = await vapidKeys(env), subs = (await env.PUSH.get('subs', 'json')) || [];
  let ok = 0; const keep = [];
  for (const s of subs) {
    const r = await sendPush(s, payload, v);
    if (r.status === 404 || r.status === 410) continue; // phone unsubscribed: forget it
    keep.push(s); if (r.ok) ok++;
  }
  if (keep.length !== subs.length) await env.PUSH.put('subs', JSON.stringify(keep));
  return ok;
}

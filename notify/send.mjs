// Lock In alerts. Reads the app's data (public read), decides who needs a nudge, sends web push.
// Run by .github/workflows/notify.yml about every 30 minutes.
// By hand:  node send.mjs --dry                      (show what would go out, send nothing)
//           node send.mjs --test andreas|parker|all  (send a test alert now)
//           node send.mjs --dry --fixture f.json --now 2026-12-10T20:10:00-07:00   (fake data, fake clock)
// The signing key comes from the VAPID_PRIVATE_KEY env var (GitHub secret; on the Mac: ~/.ff-keys/lockin_vapid_private.txt).
import webpush from 'web-push';
import fs from 'node:fs';

const PROJECT = 'lock-in-645';
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const PUB = fs.readFileSync(new URL('./vapid_public.txt', import.meta.url), 'utf8').trim();
const args = process.argv.slice(2);
const flag = n => args.includes(n);
const opt = n => { const i = args.indexOf(n); return i >= 0 ? (args[i + 1] || '') : ''; };
const DRY = flag('--dry'), TEST = opt('--test'), FIX = opt('--fixture');
const NOW = opt('--now') ? new Date(opt('--now')) : new Date();
const PRIV = (process.env.VAPID_PRIVATE_KEY || '').trim();

const NAMES = { andreas: 'Andreas', parker: 'Parker' }, OTH = { andreas: 'parker', parker: 'andreas' };
const ITEMS = { wake: 'Up by 6:45 AM', read: 'Read 20 minutes', cold: 'Cold or sauna' }, DAILY = ['wake', 'read', 'cold'];
const HOLS = ['12-25', '12-26', '01-01'];   /* same list as the app */
const ID_OK = /^(andreas|parker)_[a-z0-9]{4,12}$/;

/* ---- Firestore REST ---- */
const dec = v => {
  if (v == null) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('mapValue' in v) return decF(v.mapValue.fields);
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(dec);
  return null;
};
const decF = f => Object.fromEntries(Object.entries(f || {}).map(([k, v]) => [k, dec(v)]));
async function getJSON(u) { const r = await fetch(u); if (!r.ok) throw new Error(`${r.status} on read`); return r.json(); }
async function load() {
  if (FIX) return JSON.parse(fs.readFileSync(FIX, 'utf8'));
  const cfg = decF((await getJSON(`${BASE}/config/main`)).fields);
  const days = {}; let tok = '';
  do {
    const j = await getJSON(`${BASE}/days?pageSize=300${tok ? `&pageToken=${encodeURIComponent(tok)}` : ''}`);
    for (const d of j.documents || []) days[d.name.split('/').pop()] = decF(d.fields);
    tok = j.nextPageToken || '';
  } while (tok);
  return { cfg, days };
}
async function stamp(id, fields) {
  const mask = Object.keys(fields).map(k => `updateMask.fieldPaths=${encodeURIComponent(`push.${id}.${k}`)}`).join('&');
  const inner = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, typeof v === 'boolean' ? { booleanValue: v } : { stringValue: String(v) }]));
  const body = { fields: { push: { mapValue: { fields: { [id]: { mapValue: { fields: inner } } } } } } };
  const r = await fetch(`${BASE}/config/main?${mask}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) console.log(id, 'could not save the sent mark', r.status);
}

/* ---- dates (plain YYYY-MM-DD strings, same as the app) ---- */
const pd = s => { const [a, b, c] = s.split('-').map(Number); return new Date(Date.UTC(a, b - 1, c)); };
const ds = d => d.toISOString().slice(0, 10);
const add = (s, n) => { const d = pd(s); d.setUTCDate(d.getUTCDate() + n); return ds(d); };
const nice = s => pd(s).toLocaleDateString('en-CA', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' });
const monday = s => add(s, -((pd(s).getUTCDay() + 6) % 7));
function localNow(tz) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'America/Edmonton', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(NOW).map(x => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
  } catch (e) { return localNow('America/Edmonton'); }
}

/* ---- what does this phone need to hear right now? ---- */
export function plan(data, sub) {
  const { cfg, days } = data, who = sub.who, o = OTH[who];
  if (!NAMES[who]) return null;
  const { date: t, hour: h } = localNow(sub.tz), y = add(t, -1), start = cfg.start || '9999-12-31';
  if (t < start || (cfg.endA && cfg.endP)) return null;
  const rec = (p, d) => days[p + '_' + d] || {};
  const done = r => DAILY.every(k => r[k]);
  const hol = d => HOLS.includes(d.slice(5)) || Object.keys(NAMES).some(p => { const r = rec(p, d); return r.off && r.offType === 'holiday' && r.offOk === true; });
  const wkEnd = d => { const g = new Date(d + 'T12:00:00Z').getUTCDay(); return g === 0 || g === 6; };
  const lab = (k, d) => k === 'wake' && d && wkEnd(d) ? 'Up by 7:30 AM' : ITEMS[k];
  const open = (r, d) => DAILY.filter(k => !r[k]).map(k => lab(k, d)).join(', ');
  const msgs = [];
  if (h >= 20) {                                   /* evening: is today finished? */
    if (sub.sentE === t) return null;
    const r = rec(who, t);
    if (!r.off && !hol(t) && !done(r)) { const left = 24 - h; msgs.push({ title: 'Lock In: today is not finished', body: `Still open: ${open(r, t)}. About ${left} ${left === 1 ? 'hour' : 'hours'} left.`, tag: 'today' }); }
    return { slot: 'E', date: t, msgs };
  }
  if (h >= 9) {                                    /* morning: yesterday, locked misses, workouts */
    if (sub.sentM === t) return null;
    if (y >= start) {
      const ry = rec(who, y), rq = rec(o, y);
      if (!ry.off && !hol(y) && !done(ry)) msgs.push({ title: 'Lock In: yesterday is not finished', body: `Not ticked: ${open(ry, y)}. Add it before midnight tonight.`, tag: 'yesterday' });
      if (!rq.off && !hol(y) && !done(rq)) msgs.push({ title: `Lock In: ${NAMES[o]} has not finished yesterday`, body: `Not ticked: ${open(rq, y)}. It can still be added until midnight tonight.`, tag: 'yesterday-other' });
    }
    const z = add(t, -2);                          /* the day that locked at midnight */
    if (z >= start) for (const p of [who, o]) {
      const r = rec(p, z);
      if (!r.off && !hol(z) && !done(r)) msgs.push({ title: p === who ? `Lock In: you missed ${nice(z)}` : `Lock In: ${NAMES[p]} missed ${nice(z)}`, body: `Not done: ${open(r, z)}. Open Lock In to see what it cost.`, tag: 'miss-' + p });
    }
    const wk = monday(t); let wn = 0, wa = 0;      /* same count as the app's own warning */
    for (let i = 0; i < 7; i++) { const d = add(wk, i); if (d < start) continue; const r = rec(who, d); const w = r.workout || hol(d); if (r.off && !w) continue; wa++; if (w) wn++; }   /* v19: a holiday counts as a workout */
    const need = wa ? Math.min(4, wa) : 4, togo = need - wn, dl = 7 - ((pd(t).getUTCDay() + 6) % 7); let hl = 0; for (let i = 0; i < dl; i++) if (hol(add(t, i))) hl++;
    if (togo > 0 && dl - hl - togo <= 1) msgs.push({ title: `Lock In: ${togo} more ${togo === 1 ? 'workout' : 'workouts'} by Sunday`, body: `${dl} ${dl === 1 ? 'day' : 'days'} left this week, today included.`, tag: 'workouts' });
    return { slot: 'M', date: t, msgs };
  }
  return null;
}

/* ---- run ---- */
const data = await load();
const subs = Object.entries(data.cfg.push || {}).filter(([id, s]) => ID_OK.test(id) && s && s.on && s.sub);
if (!DRY) {
  if (!PRIV) { console.error('VAPID_PRIVATE_KEY is missing'); process.exit(1); }
  webpush.setVapidDetails('https://lock-in-645.web.app', PUB, PRIV);
}
let sent = 0;
for (const [id, s] of subs) {
  s.who = NAMES[s.who] ? s.who : id.split('_')[0];
  let job;
  if (TEST) {
    if (TEST !== 'all' && s.who !== TEST) continue;
    job = { slot: null, msgs: [{ title: 'Lock In alerts are on', body: 'This is a test. You get a nudge here when something is not ticked.', tag: 'test' }] };
  } else job = plan(data, s);
  if (!job || !job.msgs.length) { console.log(id, 'nothing to send'); continue; }
  let address; try { address = JSON.parse(s.sub); } catch (e) { console.log(id, 'bad alert address'); continue; }
  let ok = 0, gone = false;
  for (const m of job.msgs) {
    if (DRY) { console.log(id, 'WOULD SEND', JSON.stringify(m)); ok++; continue; }
    try { await webpush.sendNotification(address, JSON.stringify({ ...m, url: './' }), { TTL: 3 * 3600, urgency: 'high' }); ok++; sent++; console.log(id, 'sent', m.tag); }
    catch (e) { console.log(id, 'push failed', e.statusCode || e.message); if (e.statusCode === 404 || e.statusCode === 410) gone = true; }
  }
  if (DRY || FIX) continue;
  if (gone) await stamp(id, { on: false });                      /* the phone dropped its alert address */
  else if (ok && job.slot) await stamp(id, { [job.slot === 'E' ? 'sentE' : 'sentM']: job.date });
}
console.log(`done: ${subs.length} phone(s) with alerts on, ${sent} alert(s) sent${DRY ? ' (dry run)' : ''}`);

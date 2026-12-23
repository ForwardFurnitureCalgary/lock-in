// Lock In scores: save all of them to a file, or compare / put back days from a saved file.
//   node scores.mjs save out.json
//   node scores.mjs restore in.json            (only shows what would change)
//   node scores.mjs restore in.json --write    (puts those days back; ask Andreas first)
import fs from 'node:fs';
const B = 'https://firestore.googleapis.com/v1/projects/lock-in-645/databases/(default)/documents';
const get = async u => { const r = await fetch(u); if (!r.ok) throw new Error(r.status + ' on read'); return r.json(); };
async function all() {
  const days = {}; let t = '';
  do { const j = await get(`${B}/days?pageSize=300${t ? '&pageToken=' + encodeURIComponent(t) : ''}`); for (const d of j.documents || []) days[d.name.split('/').pop()] = d.fields || {}; t = j.nextPageToken || ''; } while (t);
  const config = (await get(`${B}/config/main`)).fields || {}; delete config.push;   /* phone alert addresses stay out of backups */
  return { saved: new Date().toISOString(), days, config };
}
const [cmd, file, w] = process.argv.slice(2);
if (cmd === 'save') { const a = await all(); if (!Object.keys(a.days).length) throw new Error('no days read'); fs.writeFileSync(file, JSON.stringify(a)); console.log(Object.keys(a.days).length, 'days saved'); }
else if (cmd === 'restore') {
  const old = JSON.parse(fs.readFileSync(file)), now = await all(), same = (a, b) => { const s = o => JSON.stringify(Object.entries(o || {}).sort()); return s(a) === s(b); };
  const diff = Object.keys(old.days).filter(k => !same(old.days[k], now.days[k]));
  console.log(diff.length, 'days differ', diff.join(' '));
  console.log('days added since the backup (left alone):', Object.keys(now.days).filter(k => !old.days[k]).length);
  if (w === '--write') for (const k of diff) { const r = await fetch(`${B}/days/${k}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: old.days[k] }) }); console.log(k, r.status); }
} else console.log('save or restore');

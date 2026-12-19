// Folder picker: browse the server's filesystem and load a folder. A successful load reloads the page.
const $ = (s) => document.querySelector(s);
document.body.insertAdjacentHTML('beforeend', `
<dialog id="picker" aria-labelledby="pkh">
  <h2 id="pkh">Open a folder</h2>
  <form id="pkform">
    <input id="pkpath" aria-label="Folder path" placeholder="/path/to/project" autocomplete="off" spellcheck="false">
    <button type="submit">Go</button>
  </form>
  <div id="pklist"></div>
  <div id="pkmsg" role="status"></div>
  <div class="pkfoot"><button id="pkcancel">Cancel</button><button id="pkload">Load this folder</button></div>
</dialog>`);
const dlg = $('#picker'), input = $('#pkpath'), list = $('#pklist'), msg = $('#pkmsg');
let current = '', busy = false;

// Folders loaded before, newest first (kept in this browser).
const KEY = 'codemap.recent';
export const recent = () => { try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch { return []; } };
export const forget = (p) => localStorage.setItem(KEY, JSON.stringify(recent().filter((x) => x !== p)));
export const remember = (p) => localStorage.setItem(KEY, JSON.stringify([p, ...recent().filter((x) => x !== p)].slice(0, 8)));
const showMap = (s) => { remember(s.root); location.assign('/map'); };

const say = (text, err = false) => { msg.textContent = text; msg.classList.toggle('err', err); };
async function api(url, opts) {
  const r = await fetch(url, opts), d = await r.json();
  if (!r.ok) throw new Error(d.error || r.statusText);
  return d;
}
function setBusy(v) {
  busy = v;
  for (const el of dlg.querySelectorAll('button, input')) el.disabled = v;
}
function row(label, target) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'item'; b.textContent = label;
  b.onclick = () => browse(target);
  return b;
}
async function browse(dir) {
  try {
    const d = await api('/api/browse?path=' + encodeURIComponent(dir));
    current = input.value = d.path;
    list.replaceChildren(...(d.parent ? [row('../', d.parent)] : []), ...d.dirs.map((n) => row(n + '/', d.path.replace(/\/$/, '') + '/' + n)));
    list.scrollTop = 0; say('');
  } catch (e) { say(e.message, true); }
}
// While the server analyzes, show its latest log line.
async function follow() {
  for (;;) {
    const s = await api('/api/status');
    if (!s.loading) return s;
    say(`Analyzing ${s.loading}\n${s.message}`);
    await new Promise((r) => setTimeout(r, 400));
  }
}
async function load() {
  if (busy) return;
  const target = input.value.trim() || current;
  setBusy(true); say(`Analyzing ${target}…`);
  try {
    await api('/api/load', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: target }) });
    const s = await follow();
    if (s.error) throw new Error(s.error);
    showMap(s);
  } catch (e) { setBusy(false); say(e.message, true); }
}
// Show the picker. With a path, load that folder straight away.
export async function open(target) {
  if (dlg.open) return;
  const s = await api('/api/status');
  setBusy(false); dlg.showModal();
  await browse(target || current || s.root || s.home);
  if (s.loading) { setBusy(true); const done = await follow(); if (done.error) { setBusy(false); say(done.error, true); } else showMap(done); }
  else if (target) { input.value = target; await load(); }
}

$('#open').onclick = () => open();
$('#pkload').onclick = load;
$('#pkcancel').onclick = () => dlg.close();
$('#pkform').onsubmit = (e) => { e.preventDefault(); browse(input.value.trim()); };
dlg.addEventListener('cancel', (e) => { if (busy) e.preventDefault(); });
dlg.addEventListener('keydown', (e) => e.stopPropagation()); // keep the map's shortcuts out of the dialog
addEventListener('keydown', (e) => { if (e.key === 'o' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName) && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); open(); } });

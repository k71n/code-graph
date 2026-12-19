// Homepage: open a folder, go back to the loaded map, or reopen a recent folder.
import { open, recent, forget, remember } from './picker.js';
import { mountServers } from './servers.js';
const $ = (s) => document.querySelector(s);
const name = (p) => p.split('/').filter(Boolean).pop() || p;

function renderRecent() {
  const items = recent().map((p) => {
    const li = document.createElement('li'), go = document.createElement('button'), rm = document.createElement('button');
    const title = document.createElement('b'), full = document.createElement('span');
    title.textContent = name(p); full.textContent = p;
    go.className = 'go'; go.append(title, full); go.onclick = () => open(p);
    rm.className = 'rm'; rm.textContent = '✕'; rm.setAttribute('aria-label', `Remove ${p} from recent folders`);
    rm.onclick = () => { forget(p); renderRecent(); };
    li.append(go, rm);
    return li;
  });
  $('#recent').replaceChildren(...items);
  $('#recentbox').hidden = !items.length;
}

const { root } = await (await fetch('/api/status')).json();
if (root) { // already loaded (e.g. passed on the command line)
  remember(root);
  $('#current').textContent = `Back to ${name(root)} →`;
  $('#current').hidden = false;
}
renderRecent();
mountServers($('#servers'));

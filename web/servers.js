// The language servers panel: what is bundled, installed and running, with Start / Stop and install help.
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const api = async (url, opts) => { const r = await fetch(url, opts), d = await r.json(); if (!r.ok) throw new Error(d.error || r.statusText); return d; };

export function mountServers(box) {
  const title = el('h2'), list = el('div'), msg = el('div');
  msg.id = 'srvmsg'; msg.setAttribute('role', 'status');
  box.replaceChildren(title, list, msg);
  const openHelp = new Set();

  async function act(id, action) {
    msg.textContent = action === 'start' ? 'Starting…' : '';
    for (const b of list.querySelectorAll('button')) b.disabled = true;
    try {
      const { reload } = await api('/api/servers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, action }) });
      if (reload) { // the folder is being read again: follow it, then redraw the page
        for (;;) {
          const s = await api('/api/status');
          if (!s.loading) { if (s.error) throw new Error(s.error); break; }
          msg.textContent = s.message;
          await new Promise((r) => setTimeout(r, 400));
        }
        location.reload(); return;
      }
      msg.textContent = '';
    } catch (e) { msg.textContent = e.message; }
    await render();
  }

  async function render() {
    const servers = await api('/api/servers');
    title.textContent = `Language servers · ${servers.filter((s) => s.running).length} running`;
    // languages in this folder first
    servers.sort((a, b) => (b.files > 0) - (a.files > 0));
    list.replaceChildren(...servers.map((s) => {
      const missing = !s.installed;
      const item = el('div', `srv${missing ? ' missing' : ''}${s.running ? ' running' : ''}`), row = el('div', 'row');
      const badge = el('span', 'badge', s.icon); badge.style.setProperty('--c', s.color); badge.setAttribute('aria-hidden', 'true');
      const have = missing ? 'not installed' : s.bundled ? 'bundled' : 'installed';
      const state = [have, s.running && 'running', s.error && 'failed'].filter(Boolean).join(' · ');
      const status = el('span', 'st', state);
      status.title = s.error || `${state} · ${s.files} file${s.files === 1 ? '' : 's'} in this folder`;
      row.append(badge, el('span', 'nm', s.name), status);
      if (missing) {
        const info = el('button', 'info', 'i');
        info.setAttribute('aria-label', `How to install the ${s.name} language server`); info.setAttribute('aria-expanded', openHelp.has(s.id));
        info.onclick = () => { openHelp.has(s.id) ? openHelp.delete(s.id) : openHelp.add(s.id); render(); };
        row.append(info);
      } else if (s.running || s.files) { // nothing to start for a language this folder does not have
        const b = el('button', '', s.running ? 'Stop' : 'Start');
        b.setAttribute('aria-label', `${b.textContent} the ${s.name} language server`);
        b.onclick = () => act(s.id, s.running ? 'stop' : 'start');
        row.append(b);
      }
      item.append(row);
      if (s.error) item.append(el('p', 'help', s.error));
      if (missing && openHelp.has(s.id)) {
        const help = el('p', 'help', 'Install it, then reload this page:'); help.append(el('code', '', s.install));
        item.append(help);
      }
      return item;
    }));
  }

  render();
  return render;
}

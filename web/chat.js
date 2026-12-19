// The Ask AI view: the conversation, the flow component drawn inside it, and the AI settings.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const api = async (url, body) => {
  const r = await fetch(url, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(await failure(r));
  return r.json();
};
// the page is read from disk on every load but the server is not: an older one does not know the chat
const failure = async (r) => (r.status === 404 ? 'This codemap server is older than the page. Stop it and start it again (npm start).' : (await r.json().catch(() => ({}))).error || r.statusText);

// A little markdown, built from escaped text only: nothing the model writes can become markup of its own.
const inline = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
function markdown(text) {
  return text.split(/^```[\w-]*$/m).map((part, i) => {
    if (i % 2) return `<pre>${esc(part.replace(/^\n|\n$/g, ''))}</pre>`;
    let html = '', list = false;
    for (const block of part.split('\n')) {
      const item = block.match(/^\s*(?:[-*]|\d+\.)\s+(.*)/);
      if (!!item !== list) { html += list ? '</ul>' : '<ul>'; list = !list; }
      if (item) html += `<li>${inline(item[1])}</li>`;
      else if (/^#{1,4}\s/.test(block)) html += `<h4>${inline(block.replace(/^#+\s*/, ''))}</h4>`;
      else if (block.trim()) html += `<p>${inline(block)}</p>`;
    }
    return html + (list ? '</ul>' : '');
  }).join('');
}

// how each link between two steps was checked; only the first three are proof
const PROVEN = new Set(['calls', 'uses', 'same function', 'returns', 'sequence']);
// the functions a call passes through; an interface method and its implementation share one name, shown once
const via = (hops) => hops.filter((h, i) => hops[i + 1]?.name !== h.name)
  .map((h) => `<button class="hop" data-file="${esc(h.file)}" data-line="${h.line}" title="${esc(h.file)}:${h.line + 1}">${esc(h.name)}</button>`).join(' → ');
const linkText = (nx) => (nx.hops ? `${nx.kind === 'possible' ? 'may call' : 'calls'} through ${via(nx.hops)}${nx.kind === 'possible' ? ' · one of several' : ' · checked'}` : ({ calls: 'calls · checked', possible: 'may call · one of several', returns: 'returns to its caller · checked', sequence: `<code>${esc(nx.name)}</code> calls one, then the other · checked`, uses: `linked by <code>${esc(nx.name)}</code> · checked`, 'same function': 'same function', text: `both mention <code>${esc(nx.name)}</code> · not proof` })[nx.kind] || 'link not checked');

export function mountChat({ context, stepCode, showStep, showPath, showHop, clearFlow }) {
  const log = $('#chatlog'), label = $('#chatmodel'), form = $('#chatform'), input = $('#chatinput'), stop = $('#chatstop'), send = $('#chatsend');
  const flows = []; // flows in the order they were drawn
  let messages = [], abort = null, current = null, shown = null; // current: { flow, step } last clicked; shown: the flow on the map

  // ---- drawing ------------------------------------------------------------------------------------
  function flowHtml(flow) {
    const k = flows.push(flow) - 1;
    const num = new Map(flow.steps.map((s) => [s.id, s.n]));
    return `<section class="flow" data-flow="${k}"><h4><span>${esc(flow.title)}</span><em>${flow.steps.length} step${flow.steps.length === 1 ? '' : 's'}</em></h4><label class="onmap"><input type="checkbox"> Show path on map</label><ol>${flow.steps.map((s, i) => {
      const code = stepCode(s);
      const links = s.next.map((nx) => `<div class="link ${PROVEN.has(nx.kind) ? '' : 'guess'}">${nx.label ? `<b>${esc(nx.label)}</b> ` : ''}${s.next.length > 1 || flow.steps[i + 1]?.id !== nx.to ? `→ step ${num.get(nx.to)} · ` : '↓ '}${linkText(nx)}</div>`).join('');
      const stops = (s.stops || []).map((x) => `<button class="hop stopline" data-file="${esc(x.file)}" data-line="${x.line}" title="${esc(x.file)}:${x.line + 1} in ${esc(x.name)}">${x.when ? `if ${esc(x.when)}` : 'always'} → ${esc(x.what)}</button>`).join('');
      return `<li><div class="step" data-step="${i}"><button class="sh" aria-current="false"><i>${s.n}</i><span>${inline(s.title)}</span><em title="${esc(s.file)}">${esc(s.file.split('/').pop())}:${s.from + 1}</em></button>
        ${s.why ? `<p>${inline(s.why)}</p>` : ''}${code.stale ? '<p class="stale">The file changed since this was drawn.</p>' : ''}${code.html}${stops ? `<div class="stops"><span>Can stop here</span>${stops}</div>` : ''}</div>${links}</li>`;
    }).join('')}</ol></section>`;
  }
  const partHtml = (p) => p.type === 'text' ? `<div class="md">${markdown(p.text)}</div>`
    : p.type === 'flow' ? flowHtml(p.flow)
    : `<div class="${p.type === 'error' ? 'err' : 'tool'}">${esc(p.text)}</div>`;
  const cap = (t) => t[0].toUpperCase() + t.slice(1);
  const openRuns = new Set(); // first step of each expanded run: the log is redrawn while it grows
  const runs = []; // that first step, by position, for the toggle event
  // a run of lookups takes one line: the current one while it works, a count once it is done
  function runHtml(steps, busy) {
    const line = (label) => `${busy ? '<i class="spin" aria-hidden="true"></i>' : ''}<span title="${esc(label)}">${esc(label)}</span>`;
    const label = busy ? `${cap(steps.at(-1).text)}…` : steps.length === 1 ? cap(steps[0].text) : `Looked through the code · ${steps.length} steps`;
    if (steps.length === 1) return `<div class="run one">${line(label)}</div>`;
    const k = runs.push(steps[0]) - 1;
    return `<details class="run" data-run="${k}"${openRuns.has(steps[0]) ? ' open' : ''}><summary>${line(label)}</summary>
      <ul>${steps.map((x) => `<li title="${esc(cap(x.text))}">${esc(cap(x.text))}</li>`).join('')}</ul></details>`;
  }
  function answerHtml(m) {
    let html = '';
    for (let i = 0; i < m.parts.length; i++) {
      if (m.parts[i].type !== 'tool') { html += partHtml(m.parts[i]); continue; }
      const from = i;
      while (m.parts[i + 1]?.type === 'tool') i++;
      html += runHtml(m.parts.slice(from, i + 1), m.waiting && i === m.parts.length - 1);
    }
    const last = m.parts.at(-1)?.type;
    if (m.waiting && last !== 'tool' && last !== 'text') html += '<div class="run one" role="status"><i class="spin" aria-hidden="true"></i><span>Thinking…</span></div>';
    return html;
  }
  const messageHtml = (m) => m.role === 'user' ? `<div class="me">${esc(m.parts[0].text)}</div>` : `<div class="ai">${answerHtml(m)}</div>`;

  function draw() {
    const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    flows.length = 0; runs.length = 0;
    log.innerHTML = messages.map(messageHtml).join('') || `<div class="hello">Ask how something works, for example “how is an issue created? show me the flow”. The answer can use the symbols, the call graph and the code of this folder, and that code is sent to the model you pick in Settings.</div>`;
    mark();
    if (atEnd) log.scrollTop = log.scrollHeight;
  }
  function mark() {
    for (const b of log.querySelectorAll('.sh')) {
      const step = b.parentElement, on = !!current && flows[+step.closest('.flow').dataset.flow] === current.flow && +step.dataset.step === current.step;
      step.classList.toggle('on', on); b.setAttribute('aria-current', on);
    }
    for (const c of log.querySelectorAll('.onmap input')) c.checked = flows[+c.closest('.flow').dataset.flow] === shown;
  }
  function open(flow, step, focus) {
    current = { flow, step };
    mark();
    showStep(flow, step);
    const el = log.querySelector(`.flow[data-flow="${flows.indexOf(flow)}"] .step[data-step="${step}"]`);
    el?.scrollIntoView({ block: 'nearest' });
    if (focus) el?.querySelector('.sh').focus();
  }
  const at = (target) => { const step = target.closest('.step'); return step && [flows[+step.closest('.flow').dataset.flow], +step.dataset.step]; };
  log.addEventListener('click', (e) => { const hop = e.target.closest('.hop'); if (hop) return showHop(hop.dataset.file, +hop.dataset.line); const hit = at(e.target); if (hit && !String(getSelection())) open(...hit); });
  log.addEventListener('toggle', (e) => { const first = runs[+e.target.dataset.run]; if (first) openRuns[e.target.open ? 'add' : 'delete'](first); }, true);
  log.addEventListener('change', (e) => {
    const flow = flows[+e.target.closest('.flow').dataset.flow];
    if (e.target.checked) showPath(flow, current?.flow === flow ? current.step : -1); else clearFlow();
  });
  log.addEventListener('keydown', (e) => {
    const hit = at(e.target), d = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!hit || !d) return;
    e.preventDefault();
    open(hit[0], Math.max(0, Math.min(hit[0].steps.length - 1, hit[1] + d)), true);
  });

  // ---- talking ------------------------------------------------------------------------------------
  const busy = (v) => { stop.hidden = !v; send.hidden = v; };
  async function ask(text) {
    const answer = { role: 'assistant', parts: [], waiting: true }, mine = [{ role: 'user', parts: [{ type: 'text', text }] }, answer];
    messages.push(...mine);
    abort = new AbortController(); busy(true); draw(); log.scrollTop = log.scrollHeight;
    try {
      const r = await fetch('/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: text, context: context() }), signal: abort.signal });
      if (!r.ok) throw new Error(await failure(r));
      const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
      for (let buffer = ''; ;) {
        const { value, done } = await reader.read();
        if (done) break;
        const lines = (buffer + value).split('\n'); buffer = lines.pop();
        let drew = null;
        for (const line of lines) {
          const e = JSON.parse(line);
          if (e.type === 'done') continue;
          if (e.type === 'reset') { messages = [...mine]; current = null; clearFlow(); continue; }
          const last = answer.parts[answer.parts.length - 1];
          if (e.type === 'text' && last?.type === 'text') last.text += e.text; else answer.parts.push(e);
          if (e.type === 'flow') drew = e.flow;
        }
        draw();
        if (drew) {
          open(drew, 0);
          log.querySelector(`.flow[data-flow="${flows.indexOf(drew)}"]`)?.scrollIntoView({ block: 'start' });
        }
      }
    } catch (e) {
      answer.parts.push(abort.signal.aborted ? { type: 'note', text: 'Stopped.' } : { type: 'error', text: e.message });
    }
    answer.waiting = false; abort = null; busy(false); draw();
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || abort) return;
    input.value = ''; fit();
    ask(text);
  };
  // the box grows with the question, up to a point
  const fit = () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 160)}px`; send.disabled = !input.value.trim(); };
  input.addEventListener('input', fit);
  label.onclick = () => $('#rail [data-view="settings"]').click();
  form.addEventListener('click', (e) => { if (e.target === form || e.target.classList.contains('bar2')) input.focus(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
    else if (e.key === 'Escape') input.blur();
  });
  stop.onclick = () => abort?.abort();
  $('#chatnew').onclick = async () => {
    abort?.abort();
    await api('/api/chat/reset', {});
    messages = []; current = null; clearFlow(); draw();
  };
  api('/api/chat').then((d) => { messages = d.messages; draw(); }).catch(() => draw());

  // ---- settings -----------------------------------------------------------------------------------
  const box = $('#aisettings');
  function settings(config) {
    const p = config.providers.find((x) => x.id === config.provider);
    label.textContent = `${p.name}${p.model || p.fallback ? ` · ${p.model || p.fallback}` : ''}`;
    box.innerHTML = `<h3>Ask AI</h3>
      <label><span>Provider</span><select id="aiprovider">${config.providers.map((x) => `<option value="${x.id}"${x === p ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
      <label><span>Model</span><input type="text" id="aimodel" value="${esc(p.model)}" placeholder="${esc(p.fallback || 'default of claude')}" spellcheck="false" autocomplete="off"></label>
      ${p.needsKey ? `<label><span>API key</span><input type="password" id="aikey" placeholder="${p.hasKey ? 'set' : 'paste key'}" autocomplete="off"></label>
        ${p.saved ? '<button class="tb" id="aiforget">Remove saved key</button>' : ''}
        <p>${p.hasKey ? (p.saved ? 'Saved on this computer, readable only by you.' : 'Taken from your environment.') : 'Stored on this computer, readable only by you.'}</p>`
        : `<p>${config.claude ? 'Uses the claude program and your subscription login.' : 'The claude program was not found. Install Claude Code and sign in.'}</p>`}
      <p id="aimsg" role="status"></p>`;
    const change = async (body) => {
      try { settings(await api('/api/ai/config', body)); } catch (e) { $('#aimsg').textContent = e.message; }
    };
    $('#aiprovider').onchange = (e) => change({ provider: e.target.value });
    $('#aimodel').onchange = (e) => change({ provider: p.id, model: e.target.value });
    if (p.needsKey) $('#aikey').onchange = (e) => e.target.value && change({ provider: p.id, key: e.target.value });
    if (p.saved) $('#aiforget').onclick = () => change({ provider: p.id, key: '' });
  }
  api('/api/ai/config').then(settings).catch((e) => { box.textContent = e.message; });

  return { focus: () => input.focus(), current: () => current, forget: () => { current = null; mark(); }, marked: (flow) => { shown = flow; mark(); } };
}

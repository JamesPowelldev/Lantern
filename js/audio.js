// Lantern — audiobooks: create them with the local narrator, then listen with follow-along.
import { initVoices } from './voices.js';

export const VOICES = [
  ['Narrators', [
    ['x_rosalind', 'Rosalind', 'very feminine · British'], ['x_celeste', 'Celeste', 'very feminine · American'],
    ['x_ashford', 'Ashford', 'deep baritone · British'], ['x_graves', 'Graves', 'deep bass · American'],
  ]],
  ['Characters', [
    ['x_sage', 'The Sage', 'slow, deep, wise storyteller'], ['x_wizard', 'Old Wizard', 'unhurried fireside tales · British'],
    ['x_hero', 'Arcade Hero', 'gruff action hero'], ['x_hype', 'Hype', 'fast, big energy'], ['x_pixie', 'Pixie', 'bright and playful'],
  ]],
  ['American', [
    ['af_heart', 'Heart', 'warm, natural'], ['af_bella', 'Bella', 'bright, expressive'], ['af_nicole', 'Nicole', 'soft, close'],
    ['af_sarah', 'Sarah', 'clear, even'], ['am_michael', 'Michael', 'calm, steady'], ['am_fenrir', 'Fenrir', 'deep'],
    ['am_puck', 'Puck', 'lively'], ['am_eric', 'Eric', 'plain, crisp'],
  ]],
  ['British', [
    ['bf_emma', 'Emma', 'warm'], ['bf_isabella', 'Isabella', 'bright'], ['bm_george', 'George', 'classic narrator'],
    ['bm_fable', 'Fable', 'storyteller'], ['bm_lewis', 'Lewis', 'deep'], ['bm_daniel', 'Daniel', 'gentle'],
  ]],
];
let customName = () => null;
const voiceName = id => customName(id) || VOICES.flatMap(g => g[1]).find(v => v[0] === id)?.[1] || (id?.startsWith('rvc:') ? 'Custom voice (deleted)' : id);
const SKIP = /^(cover|title page|copyright|contents|table of contents|also by|praise for|newsletter|index|about the publisher|discover more|sign up)/i;
const RATES = [0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
const SLEEPS = [0, 15, 30, 60, 'ch'];
const WPM = 165; // Kokoro at speed 1.0, roughly

const fmt = s => {
  s = Math.max(0, Math.round(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`;
};
const fmtLong = s => {
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
};
const qs = file => '?file=' + encodeURIComponent(file);

export function initAudio(api) {
  const { R, getS, goto, ensureText, reflow, toast, chapterAt, $, el, esc } = api;
  const audio = new Audio();
  audio.preload = 'auto';

  const A = {
    info: null,        // server info for the open book
    tts: null,         // {installed, running, device}
    order: [],         // ready chapters in reading order: [{id, title, file, duration, segs, page}]
    cur: -1,           // index into order
    seg: -1,
    follow: true,
    rate: 1, sleep: 0, sleepAt: 0,
    waitingNext: false,
    poll: 0,
    previewAudio: null,
  };

  /* ---------- custom voices ---------- */
  const voices = initVoices({
    $, el, esc, toast, paint: api.paintRange,
    kokoroVoices: () => VOICES.filter(([g]) => g !== 'Characters'),
    // passages to read aloud while recording: paragraphs from the open book
    getBookText: () => (R.blocks?.length ? R.blocks.filter(b => b.type === 'p').map(b => b.text)
      : (R.texts || []).flatMap(t => t.match(/[^.!?]+[.!?]+["”’]?(\s+[^.!?]+[.!?]+["”’]?){2,4}/g) || []).map(x => x.trim())),
    onChange: () => { if (!$('#panel').hidden && R.panelTab === 'listen' && (!A.info || A.remaking)) renderPanel(); },
  });
  customName = id => voices.nameOf(id);
  voices.load();

  /* ---------- player DOM ---------- */
  const player = $('#player');
  const P = sel => player.querySelector(sel);
  const prog = P('.pl-prog');

  function show(on) { player.hidden = !on; document.body.classList.toggle('has-player', on); }

  /* ---------- state from the server ---------- */
  async function refresh() {
    if (!R.file) return;
    const file = R.file;
    let info = null;
    try { info = await (await fetch('/api/audiobook' + qs(file))).json(); } catch { }
    if (R.file !== file) return;
    A.info = info && !info.none ? info : null;
    const m = A.info?.manifest;
    const prevId = A.order[A.cur]?.id;
    A.order = m ? (m.order || []).map(id => m.chapters[id] && { id, ...m.chapters[id] }).filter(Boolean) : [];
    if (prevId) A.cur = A.order.findIndex(c => c.id === prevId);
    show(A.order.length > 0);
    if (A.waitingNext) { const nxt = nextReadyAfter(A.waitingNext); if (nxt >= 0) { A.waitingNext = false; loadChapter(nxt, 0, true); } }
    updatePlayer();
    const st = A.info?.status?.state;
    clearTimeout(A.poll);
    if (st === 'running' || st === 'queued' || !$('#panel').hidden && R.panelTab === 'listen') {
      A.poll = setTimeout(refresh, st === 'running' || st === 'queued' ? 2000 : 6000);
    }
    if (!$('#panel').hidden && R.panelTab === 'listen') renderPanel(false);
  }
  function nextReadyAfter(id) {
    const ids = A.info?.manifest?.order || [];
    const i = ids.indexOf(id);
    for (let k = i + 1; k < ids.length; k++) { const j = A.order.findIndex(c => c.id === ids[k]); if (j >= 0) return j; else return -1; }
    return -1;
  }

  /* ---------- chapters from the book's text ---------- */
  async function buildChapters() {
    const pages = await ensureText();
    if (!pages) return [];
    const S = getS();
    const blocks = reflow(pages, { hideRepeats: S.hideRepeats });
    const entries = [];
    for (const c of R.chapters) {
      const last = entries[entries.length - 1];
      if (last && last.page === c.page) { last.title = c.title; continue; }
      entries.push({ page: c.page, title: c.title });
    }
    const groups = [];
    const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40);
    if (entries.length) {
      let ei = -1, cur = null;
      blocks.forEach((b, i) => {
        while (ei + 1 < entries.length && entries[ei + 1].page <= b.page) { ei++; cur = null; }
        if (!cur) {
          const e = entries[ei] || { page: 1, title: 'Opening' };
          cur = { id: `${e.page}-${slug(e.title)}`, title: e.title, page: b.page, blocks: [] };
          groups.push(cur);
        }
        push(cur, b, i);
      });
    } else {
      let cur = null, words = 0, n = 0;
      blocks.forEach((b, i) => {
        if (!cur || (words > 4500 && b.type !== 'p')) {
          cur = { id: `part-${++n}`, title: `Part ${n}`, page: b.page, blocks: [] }; groups.push(cur); words = 0;
        }
        words += b.text.split(/\s+/).length; push(cur, b, i);
      });
      groups.forEach(g => { const last = g.blocks[g.blocks.length - 1]; g.title += ` (pages ${g.page}–${last ? last.page : g.page})`; });
    }
    function push(g, b, i) {
      if (b.type === 'img') return;
      g.blocks.push({ b: i, page: b.page, kind: b.type === 'brk' ? 'brk' : b.type, text: b.type === 'brk' ? '' : b.text });
    }
    return groups.filter(g => g.blocks.some(b => b.text.trim()));
  }

  /* ---------- Listen panel ---------- */
  let draft = null; // {chapters, voice, speed, picked:Set}
  async function renderPanel(full = true) {
    const body = $('[data-body=listen]');
    if (full) body.innerHTML = '<div class="hint">Loading…</div>';
    if (!A.tts || full) { try { A.tts = await (await fetch('/api/tts')).json(); } catch { A.tts = { installed: false }; } }
    if (!A.tts.installed) {
      body.innerHTML = `<div class="ab-empty"><h4>Narrator not installed</h4><p>Run <code>tts\\setup.bat</code> in the Lantern folder once, then come back here.</p></div>`;
      return;
    }
    if (A.info && !A.remaking) return renderStatus(body);
    if (full || !draft) await renderCreate(body);
  }

  async function renderCreate(body) {
    body.innerHTML = '<div class="hint">Reading the book’s chapters…</div>';
    const chapters = await buildChapters();
    await voices.load(); const mine = voices.ready();
    const S = getS();
    const prevJob = A.info?.job;
    draft = {
      chapters,
      voice: prevJob?.voice || localStorage['lantern.voice'] || 'af_heart',
      speed: prevJob?.speed || 1,
      style: prevJob?.style || localStorage['lantern.perfStyle'] || 'natural',
      cast: prevJob ? prevJob.cast !== false : localStorage['lantern.fullCast'] !== '0',
      picked: new Set(chapters.filter(c => !SKIP.test(c.title.trim())).map(c => c.id)),
    };
    const words = c => c.blocks.reduce((a, b) => a + (b.text ? b.text.split(/\s+/).length : 0), 0);
    chapters.forEach(c => c.words = words(c));
    const device = A.tts.device || (A.tts.running ? 'CPU' : null);
    body.innerHTML = `
      <div class="ab">
        <p class="ab-intro">Turn <b>${esc(R.title)}</b> into an audiobook, read by a natural voice running on this computer. You can start listening as soon as the first chapter is ready.</p>
        <label class="ab-label">Voice</label>
        <div class="ab-row">
          <select id="abVoice">${(mine.length ? `<optgroup label="Your voices">${mine.map(v => `<option value="rvc:${v.id}">${esc(v.name)} · ${v.source === 'trained' ? 'trained from recordings' : 'imported model'}</option>`).join('')}</optgroup>` : '')
            + VOICES.map(([g, vs]) => `<optgroup label="${g}">${vs.map(([id, n, d]) => `<option value="${id}">${n} · ${d}</option>`).join('')}</optgroup>`).join('')}</select>
          <button class="btn" id="abPreview" title="Hear this voice read from the page you're on">▶ Preview</button>
        </div>
        <button class="link ab-myvoices" id="abVoices">🎙 Your voices — use your own voice or a voice model…</button>
        <label class="ab-label">Narration pace <output id="abSpeedOut"></output></label>
        <input type="range" id="abSpeed" min="0.8" max="1.3" step="0.05">
        <div class="ab-label">Performance</div>
        <div class="seg small" id="abStyle">
          <button data-style="measured" title="Even and calm, minimal variation">Measured</button>
          <button data-style="natural" title="Natural pauses, livelier questions and dialogue">Natural</button>
          <button data-style="dramatic" title="Longer pauses, bigger contrasts, more energy">Dramatic</button>
        </div>
        <label class="switch-row ab-switch"><span>Full cast<small>Characters who speak get their own voices, matched to their gender. The narrator reads everything else.</small></span><input type="checkbox" id="abCast"><i></i></label>
        <div class="ab-label ab-chhead">Chapters <span><button class="link" id="abAll">All</button> · <button class="link" id="abNone">None</button></span></div>
        <ul class="ab-chapters" id="abChapters">${chapters.map(c => `
          <li><label><input type="checkbox" data-id="${esc(c.id)}"><span class="t">${esc(c.title)}</span><span class="n">${fmtLong(c.words / WPM * 60 / draft.speed)}</span></label></li>`).join('')}</ul>
        <div class="ab-sum" id="abSum"></div>
        <button class="btn primary wide" id="abCreate">Create audiobook</button>
        ${A.remaking ? '<button class="btn ghost wide" id="abCancel">Cancel</button>' : ''}
        <p class="ab-note">Audio is saved in <code>library/_audio</code> as one MP3 per chapter, so you can also copy it to your phone.${device ? '' : ' The narrator starts the first time you preview or create.'}</p>
      </div>`;
    const v = $('#abVoice'), sp = $('#abSpeed');
    v.value = draft.voice; if (v.value !== draft.voice) draft.voice = v.value = 'af_heart';
    sp.value = draft.speed; api.paintRange(sp);
    $('#abVoices').onclick = () => voices.open();
    const sum = () => {
      $('#abSpeedOut').textContent = (+draft.speed).toFixed(2) + '×';
      const w = chapters.filter(c => draft.picked.has(c.id)).reduce((a, c) => a + c.words, 0);
      const secs = w / WPM * 60 / draft.speed;
      const rate = device === 'CPU' ? 8 : 30;
      $('#abSum').innerHTML = draft.picked.size
        ? `${draft.picked.size} chapter${draft.picked.size === 1 ? '' : 's'} · about <b>${fmtLong(secs)}</b> of audio · roughly ${fmtLong(Math.max(60, secs / rate))} to create${device ? ` on your ${device}` : ''}`
        : 'Pick at least one chapter.';
      $('#abCreate').disabled = !draft.picked.size;
    };
    $$('#abChapters input').forEach(cb => {
      cb.checked = draft.picked.has(cb.dataset.id);
      cb.onchange = () => { cb.checked ? draft.picked.add(cb.dataset.id) : draft.picked.delete(cb.dataset.id); sum(); };
    });
    $('#abAll').onclick = () => { chapters.forEach(c => draft.picked.add(c.id)); $$('#abChapters input').forEach(c => c.checked = true); sum(); };
    $('#abNone').onclick = () => { draft.picked.clear(); $$('#abChapters input').forEach(c => c.checked = false); sum(); };
    v.onchange = () => { draft.voice = v.value; localStorage['lantern.voice'] = v.value; };
    sp.oninput = () => { draft.speed = +sp.value; api.paintRange(sp); sum(); };
    $$('#abStyle button').forEach(b => {
      b.classList.toggle('on', b.dataset.style === draft.style);
      b.onclick = () => { draft.style = b.dataset.style; localStorage['lantern.perfStyle'] = draft.style; $$('#abStyle button').forEach(x => x.classList.toggle('on', x === b)); };
    });
    $('#abCast').checked = draft.cast;
    $('#abCast').onchange = () => { draft.cast = $('#abCast').checked; localStorage['lantern.fullCast'] = draft.cast ? '1' : '0'; };
    $('#abPreview').onclick = preview;
    $('#abCreate').onclick = create;
    if ($('#abCancel')) $('#abCancel').onclick = () => { A.remaking = false; renderPanel(); };
    sum();
  }

  async function preview() {
    const btn = $('#abPreview');
    if (A.previewAudio && !A.previewAudio.paused) { A.previewAudio.pause(); btn.textContent = '▶ Preview'; return; }
    btn.textContent = 'Warming up…'; btn.disabled = true;
    const pageText = R.texts?.[R.page - 1] || '';
    // start at the first quote on the page if there is one, so the preview shows off the cast
    const q = pageText.indexOf('“');
    const from = q > 0 ? Math.max(pageText.lastIndexOf('. ', q) + 2, q - 200) : 0;
    let text = pageText.slice(from, from + 520);
    const cut = Math.max(text.lastIndexOf('. '), text.lastIndexOf('.” '), text.lastIndexOf('?” '));
    if (cut > 120) text = text.slice(0, cut + 2).trim();
    if (text.length < 40) text = `Hello. I'll be reading ${R.title} for you. Sit back and enjoy the story.`;
    try {
      const r = await fetch('/api/tts/preview', { method: 'POST', body: JSON.stringify({ voice: draft.voice, speed: draft.speed, style: draft.style, cast: draft.cast, text }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Preview failed');
      const url = URL.createObjectURL(await r.blob());
      A.previewAudio?.pause();
      A.previewAudio = new Audio(url);
      if (!audio.paused) pause();
      A.previewAudio.play();
      btn.textContent = '■ Stop';
      A.previewAudio.onended = () => { btn.textContent = '▶ Preview'; };
      A.tts.running = true;
    } catch (e) { toast(e.message); btn.textContent = '▶ Preview'; }
    btn.disabled = false;
  }

  async function create() {
    const btn = $('#abCreate');
    btn.disabled = true; btn.textContent = 'Starting the narrator…';
    const chapters = draft.chapters.map(({ words, ...c }) => ({ ...c, skip: !draft.picked.has(c.id) }));
    try {
      const r = await fetch('/api/audiobook' + qs(R.file), {
        method: 'POST',
        body: JSON.stringify({ title: R.title, voice: draft.voice, speed: draft.speed, style: draft.style, cast: draft.cast, hideRepeats: getS().hideRepeats, chapters }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'Could not start');
      A.remaking = false;
      toast('Narration started. The first chapter will be ready shortly.');
      await refresh();
      renderPanel();
    } catch (e) { toast(e.message); btn.disabled = false; btn.textContent = 'Create audiobook'; }
  }

  function renderStatus(body) {
    const st = A.info.status || {}, job = A.info.job || {}, m = A.info.manifest || { chapters: {} };
    const working = st.state === 'running' || st.state === 'queued';
    const made = (job.chapters || []).map(c => m.chapters?.[c.id]).filter(Boolean);
    const total = (job.chapters || []).length, ready = made.length;
    const totalDur = made.reduce((a, c) => a + c.duration, 0);
    const playing = A.order[A.cur]?.id;
    const scroller = body.querySelector('.ab-chapters');
    const keepScroll = scroller ? scroller.scrollTop : 0;
    body.innerHTML = `
      <div class="ab">
        <div class="ab-head">
          <div><div class="ab-voice">${esc(voiceName(job.voice))} <span>· pace ${(+job.speed || 1).toFixed(2)}×</span></div>
          <div class="ab-meta">${{ measured: 'Measured', natural: 'Natural', dramatic: 'Dramatic' }[job.style] || 'Natural'} performance${job.cast !== false ? ' · full cast' : ''}</div>
          <div class="ab-meta">${ready} of ${total} chapters ready${totalDur ? ' · ' + fmtLong(totalDur) : ''}</div></div>
          <span class="chip ${st.state}">${{ running: 'Narrating', queued: 'Queued', done: 'Ready', stopped: 'Paused', error: 'Problem' }[st.state] || st.state || ''}</span>
        </div>
        ${working ? `
          <div class="ab-progress"><i style="width:${Math.round((st.pct || 0) * 100)}%"></i></div>
          <div class="ab-meta">${st.current ? 'Narrating “' + esc(st.current) + '”' : 'Starting the narrator…'}${st.eta ? ' · about ' + fmtLong(st.eta) + ' left' : ''}${st.device ? ' · ' + st.device : ''}</div>` : ''}
        ${st.state === 'error' ? `<div class="ab-err">${esc(st.error || 'Something went wrong.')} You can resume, and finished chapters are kept.</div>` : ''}
        <div class="ab-actions">
          ${ready ? `<button class="btn primary" id="abPlayHere">▶ Listen from this page</button>` : ''}
          ${working ? `<button class="btn" id="abStop">Pause creating</button>` : ''}
          ${!working && ready < total ? `<button class="btn" id="abResume">Resume creating</button>` : ''}
        </div>
        <ul class="ab-chapters list">${(job.chapters || []).map(c => {
          const done = m.chapters?.[c.id];
          const now = working && st.current === c.title && !done;
          return `<li class="${done ? 'ready' : ''} ${playing === c.id ? 'playing' : ''}" data-id="${esc(c.id)}">
            <span class="dot ${done ? 'ok' : now ? 'now' : ''}">${done ? (playing === c.id ? '♪' : '▶') : ''}</span>
            <span class="t">${esc(c.title)}</span><span class="n">${done ? fmt(done.duration) : now ? Math.round((st.chapterPct || 0) * 100) + '%' : ''}</span></li>`;
        }).join('')}</ul>
        ${m.cast?.length ? `<details class="ab-cast" ${A.castOpen ? 'open' : ''}><summary>Cast · ${m.cast.length} speaking characters</summary>
          <ul>${m.cast.map(c => `<li><span class="t">${esc(c.name)}</span><span class="n">${esc(c.voiceName)} · ${c.lines} line${c.lines === 1 ? '' : 's'}</span></li>`).join('')}</ul></details>` : ''}
        <div class="ab-foot">
          <button class="link" id="abOpen">Open folder</button> ·
          <button class="link" id="abRemake">New voice…</button> ·
          <button class="link danger" id="abDelete">Delete audio</button>
        </div>
      </div>`;
    body.querySelector('.ab-chapters').scrollTop = keepScroll;
    body.querySelector('.ab-cast')?.addEventListener('toggle', e => { A.castOpen = e.target.open; });
    body.querySelectorAll('.ab-chapters li.ready').forEach(li => li.onclick = () => {
      const i = A.order.findIndex(c => c.id === li.dataset.id); if (i >= 0) loadChapter(i, 0, true);
    });
    $('#abPlayHere') && ($('#abPlayHere').onclick = () => playFromPage(R.page));
    $('#abStop') && ($('#abStop').onclick = async () => { await fetch('/api/audiobook/stop' + qs(R.file), { method: 'POST' }); toast('Will pause after the current paragraph'); setTimeout(refresh, 800); });
    $('#abResume') && ($('#abResume').onclick = async () => { await fetch('/api/audiobook/resume' + qs(R.file), { method: 'POST' }); refresh(); });
    $('#abOpen').onclick = () => fetch('/api/audiobook/open' + qs(R.file), { method: 'POST' });
    $('#abRemake').onclick = () => { A.remaking = true; renderPanel(); };
    $('#abDelete').onclick = async () => {
      if (!confirm('Delete this audiobook?\n\nThe audio folder is moved to library/_removed.')) return;
      pause(); A.cur = -1; audio.removeAttribute('src');
      await fetch('/api/audiobook' + qs(R.file), { method: 'DELETE' });
      localStorage.removeItem(posKey());
      await refresh(); renderPanel();
    };
  }

  /* ---------- playback ---------- */
  const posKey = () => 'lantern.audio.' + R.id;
  function savePos() {
    const c = A.order[A.cur];
    if (c && R.id) localStorage[posKey()] = JSON.stringify({ id: c.id, t: audio.currentTime, rate: A.rate });
  }
  function loadChapter(i, t = 0, play = false) {
    const c = A.order[i]; if (!c) return;
    A.cur = i; A.seg = -1;
    const src = `/audio/${encodeURIComponent(A.info.dir)}/${c.file}`;
    if (!audio.src.endsWith(src)) audio.src = src;
    const go = () => { audio.currentTime = Math.min(t, (audio.duration || c.duration) - 0.2); if (play) audio.play().catch(() => { }); };
    if (audio.readyState >= 1 && audio.src.endsWith(src)) go(); else audio.addEventListener('loadedmetadata', go, { once: true });
    audio.playbackRate = A.rate;
    A.follow = true;
    updatePlayer(); setMedia();
  }
  function play() {
    if (!A.order.length) return;
    if (A.cur < 0) {
      const saved = JSON.parse(localStorage[posKey()] || 'null');
      const i = saved ? A.order.findIndex(c => c.id === saved.id) : -1;
      if (saved?.rate) A.rate = saved.rate;
      if (i >= 0 && Math.abs(pageOf(i, saved.t) - R.page) < 4) return loadChapter(i, saved.t, true);
      return playFromPage(R.page);
    }
    A.previewAudio?.pause();
    audio.play().catch(() => { });
  }
  function pause() { audio.pause(); savePos(); }
  function toggle() { audio.paused ? play() : pause(); }
  function pageOf(i, t) {
    const c = A.order[i]; if (!c) return 0;
    let p = c.page; for (const s of c.segs) { if (s.t <= t) p = s.p; else break; } return p;
  }
  function playFromPage(page) {
    if (!A.order.length) return toast('No chapters are ready yet');
    // first narrated paragraph on or after this page
    for (let i = 0; i < A.order.length; i++) {
      const s = A.order[i].segs.find(s => s.p >= page);
      if (s) return loadChapter(i, s.t, true);
    }
    loadChapter(A.order.length - 1, 0, true);
  }
  function playBlock(b) {
    for (let i = 0; i < A.order.length; i++) {
      const segs = A.order[i].segs;
      const k = segs.findIndex(s => s.b >= b);
      if (k >= 0 && (k > 0 || segs[0].b === b || i === 0)) { loadChapter(i, segs[k].t, true); return true; }
    }
    toast('That part has no narration yet'); return false;
  }
  function skip(sec) {
    const t = audio.currentTime + sec;
    if (t < 0 && A.cur > 0) return loadChapter(A.cur - 1, Math.max(0, A.order[A.cur - 1].duration + t), !audio.paused);
    if (t > (audio.duration || 0) && A.cur < A.order.length - 1) return loadChapter(A.cur + 1, 0, !audio.paused);
    audio.currentTime = Math.max(0, t);
  }
  function chapterStep(d) {
    if (d < 0 && audio.currentTime > 4) { audio.currentTime = 0; return; }
    const i = A.cur + d;
    if (i >= 0 && i < A.order.length) loadChapter(i, 0, !audio.paused || d > 0);
  }

  /* ---------- follow along ---------- */
  function onTime() {
    const c = A.order[A.cur]; if (!c) return;
    const t = audio.currentTime;
    let lo = 0, hi = c.segs.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (c.segs[mid].t <= t) lo = mid; else hi = mid - 1; }
    if (lo !== A.seg) { A.seg = lo; onSegment(c.segs[lo]); }
    // sleep timer
    if (A.sleepAt && A.sleep !== 'ch') {
      const left = (A.sleepAt - Date.now()) / 1000;
      audio.volume = Math.max(0, Math.min(1, left / 10));
      if (left <= 0) { pause(); audio.volume = 1; A.sleep = 0; A.sleepAt = 0; toast('Sleep timer: paused'); }
    }
    updateTimes();
    if (Math.floor(t) % 5 === 0) savePos();
  }
  function onSegment(s) {
    if (!s) return;
    // highlight the paragraph in text view
    const sameText = A.info?.manifest?.hideRepeats === getS().hideRepeats;
    document.querySelectorAll('.speaking').forEach(e => e.classList.remove('speaking'));
    if (getS().mode === 'reflow' && sameText && s.b != null) {
      const elx = document.querySelector(`#reflowText [data-b="${s.b}"]`);
      if (elx) {
        elx.classList.add('speaking');
        if (A.follow && !audio.paused) {
          const view = $('#reflowView'), r = elx.getBoundingClientRect(), vr = view.getBoundingClientRect();
          if (r.top < vr.top + 40 || r.top > vr.top + vr.height * 0.6) {
            A.autoScrolling = Date.now();
            view.scrollTo({ top: view.scrollTop + r.top - vr.top - vr.height * 0.25, behavior: 'smooth' });
          }
        }
      }
    } else if (A.follow && !audio.paused && s.p) {
      const visible = api.visiblePages();
      if (!visible.includes(s.p)) { A.autoScrolling = Date.now(); goto(s.p, s.p > R.page ? 'next' : 'prev'); }
    }
  }
  // The reader moving the book themselves pauses follow-along until they tap "Follow".
  function userMoved() {
    if (audio.paused || !A.follow) return;
    if (A.autoScrolling && Date.now() - A.autoScrolling < 1200) return;
    A.follow = false; updatePlayer();
  }
  ['wheel', 'touchmove'].forEach(ev => $('#stage').addEventListener(ev, userMoved, { passive: true }));
  ['#prevZone', '#nextZone', '#scrub', '#tocList', '#markList', '#searchResults'].forEach(s => $(s).addEventListener('pointerdown', userMoved));
  addEventListener('keydown', e => { if (/^(Arrow|Page|Home|End| )/.test(e.key) && !/INPUT|SELECT/.test(document.activeElement?.tagName)) userMoved(); });

  /* ---------- read from here (word / page / where I stopped) ---------- */
  // The narration's paragraph numbers come from the text as it was when the audiobook was made.
  let nb = { key: '', blocks: null };
  async function narratedBlocks() {
    const hide = A.info?.manifest?.hideRepeats ?? getS().hideRepeats;
    const key = R.id + '|' + hide;
    if (nb.key !== key) { const pages = await ensureText(); nb = { key, blocks: pages ? reflow(pages, { hideRepeats: hide }) : [] }; }
    return nb.blocks;
  }
  const wordsBefore = (text, at) => { while (at > 0 && /\S/.test(text[at - 1])) at--; return text.slice(0, at).split(/\s+/).filter(Boolean).length; };
  const wordAt = (text, at) => {
    let a = at, b = at; while (a > 0 && /\S/.test(text[a - 1])) a--; while (b < text.length && /\S/.test(text[b])) b++;
    return text.slice(a, b).replace(/^[“"‘'(\[]+|[”"’'),.;:!?\]]+$/g, '');
  };
  // Where in the audio a word starts: {i: chapter index, t: seconds}
  function timeOf(b, w) {
    for (let i = 0; i < A.order.length; i++) {
      const segs = A.order[i].segs, k = segs.findIndex(s => s.b === b);
      if (k < 0) continue;
      const s = segs[k], end = (segs[k + 1]?.t ?? A.order[i].duration) - s.t;
      let t = 0;
      if (s.w?.length) {  // phrase timings recorded by the narrator
        let j = 0; while (j + 1 < s.w.length && s.w[j + 1][0] <= w) j++;
        const [w0, t0] = s.w[j], [w1, t1] = s.w[j + 1] || [null, end * 0.97];
        t = t0 + (w1 != null && w1 > w0 ? (w - w0) / (w1 - w0) : 0) * (t1 - t0) * (w1 == null ? 0 : 1);
        if (w1 == null && w > w0) {  // last phrase: estimate from its length
          const total = (narratedText(b) || '').split(/\s+/).filter(Boolean).length || w + 1;
          t = t0 + (w - w0) / Math.max(1, total - w0) * (end * 0.97 - t0);
        }
      } else {             // older audio: spread the paragraph evenly
        const total = (narratedText(b) || '').split(/\s+/).filter(Boolean).length || 1;
        t = end * 0.95 * (w / total);
      }
      return { i, t: Math.max(0, s.t + t - 0.15) };
    }
    return null;
  }
  const narratedText = b => nb.blocks?.[b]?.text;
  function playAt(p) { if (!p) return toast('That part has no narration yet — make it in Listen'), false; loadChapter(p.i, p.t, true); return true; }

  // Text view: the clicked spot → {b, at} in the narrated text
  async function spotInText(x, y) {
    const r = document.caretRangeFromPoint?.(x, y); if (!r) return null;
    const host = r.startContainer.parentElement?.closest('#reflowText [data-b]'); if (!host) return null;
    let at = 0;
    const walk = document.createTreeWalker(host, NodeFilter.SHOW_TEXT, { acceptNode: n => n.parentElement.closest('.pgnum') ? 2 : 1 });
    for (let n; (n = walk.nextNode());) { if (n === r.startContainer) { at += r.startOffset; break; } at += n.length; }
    const blocks = await narratedBlocks(), mine = R.blocks?.[+host.dataset.b];
    let b = +host.dataset.b;
    if (mine && blocks[b]?.text !== mine.text) {  // the reader's "hide repeats" differs from the audio's
      let best = -1; blocks.forEach((x, i) => { if (x.text === mine.text && (best < 0 || Math.abs(i - b) < Math.abs(best - b))) best = i; }); b = best;
    }
    if (b < 0 || !blocks[b]?.text) return null;
    return { b, at, word: wordAt(blocks[b].text, at), page: pageOfBlock(blocks, b, at) };
  }
  function pageOfBlock(blocks, b, at) {
    const blk = blocks[b]; let p = blk.page;
    for (const m of blk.marks || []) if (m.at <= at) p = m.page;
    return p;
  }
  // Page views: the clicked word on the PDF page → {b, at} in the narrated text
  async function spotOnPage(pg, x, y) {
    const n = +pg.dataset.page, scale = +pg.dataset.scale;
    const pages = await ensureText(); const lines = pages?.[n - 1]?.lines; if (!lines) return null;
    const vp = (await R.doc.getPage(n)).getViewport({ scale });
    const rc = pg.getBoundingClientRect();
    const [px, py] = vp.convertToPdfPoint((x - rc.left) * vp.width / rc.width, (y - rc.top) * vp.height / rc.height);
    let hit = null;
    for (const l of lines) for (const it of l.items) {
      const [str, ix, iy, w, size] = it;
      if (px >= ix - 2 && px <= ix + w + 2 && py >= iy - size * 0.3 && py <= iy + size * 0.95 && str.trim()) { hit = { l, it }; break; }
    }
    if (!hit) return null;
    const [str, ix, , w] = hit.it;
    const full = measure(str) || 1; let ci = 0;
    while (ci < str.length && ix + w * measure(str.slice(0, ci + 1)) / full < px) ci++;
    // offset of that character within the line's text
    let cursor = 0, lineAt = -1;
    for (const it of hit.l.items) { const k = hit.l.t.indexOf(it[0], cursor); if (k < 0) continue; if (it === hit.it) { lineAt = k + ci; break; } cursor = k + it[0].length; }
    if (lineAt < 0) lineAt = 0;
    const lt = hit.l.t.trim(); lineAt = Math.max(0, lineAt - (hit.l.t.length - hit.l.t.trimStart().length));
    // find this line inside the narrated paragraphs that cover page n
    const blocks = await narratedBlocks();
    for (let b = 0; b < blocks.length; b++) {
      const blk = blocks[b]; if (!blk.text || blk.type === 'img') continue;
      const mk = (blk.marks || []).find(m => m.page === n);
      if (!mk && blk.page !== n) continue;
      const k = blk.text.indexOf(lt, mk ? mk.at : 0);
      if (k >= 0) { const at = k + Math.min(lineAt, lt.length - 1); return { b, at, word: wordAt(blk.text, at), page: n }; }
    }
    return { b: -1, page: n, word: wordAt(str, ci) };
  }
  const measureCtx = document.createElement('canvas').getContext('2d');
  measureCtx.font = '100px "Times New Roman", serif';
  const measure = s => measureCtx.measureText(s).width;

  // the little menu
  const menu = el('div', 'read-menu'); menu.hidden = true; document.body.appendChild(menu);
  function closeMenu() { menu.hidden = true; document.querySelectorAll('.read-mark').forEach(m => m.remove()); }
  addEventListener('pointerdown', e => { if (!menu.hidden && !menu.contains(e.target)) closeMenu(); }, true);
  addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); });
  ['#reflowView', '#pagesView'].forEach(s => $(s).addEventListener('scroll', closeMenu, { passive: true }));
  function openMenu(x, y, spot) {
    const items = [];
    if (spot.b >= 0 && spot.word) {
      const w = spot.word.length > 22 ? spot.word.slice(0, 20) + '…' : spot.word;
      items.push(['word', `Read from “${esc(w)}”`, timeOf(spot.b, wordsBefore(nb.blocks[spot.b].text, spot.at))]);
    }
    const pageSeg = (() => { for (let i = 0; i < A.order.length; i++) { const s = A.order[i].segs.find(s => s.p >= spot.page); if (s) return { i, t: s.t }; } return null; })();
    items.push(['page', `Read from page ${spot.page}`, pageSeg]);
    const saved = JSON.parse(localStorage[posKey()] || 'null'), si = saved ? A.order.findIndex(c => c.id === saved.id) : -1;
    if (si >= 0 && saved.t > 1 && !(A.cur === si && !audio.paused)) items.push(['resume', `Continue where I stopped · p. ${pageOf(si, saved.t)}`, { i: si, t: saved.t }]);
    menu.innerHTML = `<div class="rm-head">Listen</div>` + items.map(([k, label, at], n) =>
      `<button data-n="${n}" ${at ? '' : 'disabled title="Not narrated yet — make this chapter in Listen"'}><svg class="ic"><use href="#i-play"/></svg>${label}</button>`).join('');
    menu.querySelectorAll('button').forEach(btn => btn.onclick = () => { const at = items[+btn.dataset.n][2]; closeMenu(); playAt(at); });
    menu.hidden = false;
    const mw = menu.offsetWidth, mh = menu.offsetHeight;
    menu.style.left = Math.max(8, Math.min(innerWidth - mw - 8, x - 14)) + 'px';
    menu.style.top = (y + 16 + mh > innerHeight - 8 ? y - mh - 12 : y + 16) + 'px';
  }
  function markWord(x, y) {
    const m = el('div', 'read-mark'); m.style.left = x + 'px'; m.style.top = y + 'px'; document.body.appendChild(m);
  }
  let clickTimer = 0;
  // Text view: click a word (double-click plays straight away)
  $('#reflowText').addEventListener('click', e => {
    if (!A.order.length || e.target.closest('a,button,figure') || !window.getSelection()?.isCollapsed) return;
    clearTimeout(clickTimer);
    const { clientX: x, clientY: y } = e;
    clickTimer = setTimeout(async () => { const s = await spotInText(x, y); if (s) { markWord(x, y); openMenu(x, y, s); } }, 260);
  });
  $('#reflowText').addEventListener('dblclick', async e => {
    clearTimeout(clickTimer); closeMenu();
    if (!A.order.length) return;
    window.getSelection()?.removeAllRanges();
    const s = await spotInText(e.clientX, e.clientY);
    if (s) playAt(timeOf(s.b, wordsBefore(nb.blocks[s.b].text, s.at)));
  });
  // Right-click anywhere in the book opens the same menu
  $('#stage').addEventListener('contextmenu', async e => {
    if (!A.order.length) return;
    const pg = e.target.closest('.pg[data-page][data-scale]');
    if (!pg && !e.target.closest('#reflowText')) return;
    e.preventDefault();
    const s = pg ? await spotOnPage(pg, e.clientX, e.clientY) : await spotInText(e.clientX, e.clientY);
    openMenu(e.clientX, e.clientY, s || { b: -1, page: pg ? +pg.dataset.page : R.page });
  });
  // Page views: called by the reader before a click turns the page. True = handled here.
  async function pageClick(e) {
    if (!A.order.length) return false;
    const pg = e.target.closest('.pg[data-page][data-scale]'); if (!pg) return false;
    const s = await spotOnPage(pg, e.clientX, e.clientY);
    if (!s || !s.word) return false;
    markWord(e.clientX, e.clientY); openMenu(e.clientX, e.clientY, s);
    return true;
  }

  /* ---------- player UI ---------- */
  function updateTimes() {
    const c = A.order[A.cur];
    const d = audio.duration || c?.duration || 0;
    P('.pl-time').textContent = `${fmt(audio.currentTime)} / ${fmt(d)}`;
    if (!A.dragging) { prog.max = d || 1; prog.value = audio.currentTime; api.paintRange(prog); }
  }
  function updatePlayer() {
    const c = A.order[A.cur];
    P('.pl-play').innerHTML = audio.paused ? '<svg class="ic"><use href="#i-play"/></svg>' : '<svg class="ic"><use href="#i-pause"/></svg>';
    P('.pl-play').title = audio.paused ? 'Play (P)' : 'Pause (P)';
    P('.pl-title').textContent = c ? c.title : (A.order.length ? 'Press play to listen' : '');
    P('.pl-rate').textContent = A.rate + '×';
    P('.pl-follow').classList.toggle('on', A.follow);
    P('.pl-follow').title = A.follow ? 'Following along: the page turns with the narration' : 'Return to the narration';
    P('.pl-follow').classList.toggle('pulse', !A.follow && !audio.paused);
    P('.pl-sleep').classList.toggle('on', !!A.sleep);
    P('.pl-sleep span').textContent = A.sleep === 'ch' ? 'ch' : A.sleep ? Math.max(1, Math.round((A.sleepAt - Date.now()) / 60000)) + 'm' : '';
    player.classList.toggle('playing', !audio.paused);
    updateTimes();
  }
  P('.pl-play').onclick = toggle;
  P('.pl-back').onclick = () => skip(-15);
  P('.pl-fwd').onclick = () => skip(15);
  P('.pl-prev').onclick = () => chapterStep(-1);
  P('.pl-next').onclick = () => chapterStep(1);
  P('.pl-rate').onclick = () => { A.rate = RATES[(RATES.indexOf(A.rate) + 1) % RATES.length]; audio.playbackRate = A.rate; savePos(); updatePlayer(); };
  P('.pl-follow').onclick = () => {
    A.follow = true; A.seg = -1;
    if (audio.paused && A.cur < 0) play(); else onTime();
    updatePlayer();
  };
  P('.pl-sleep').onclick = () => {
    A.sleep = SLEEPS[(SLEEPS.indexOf(A.sleep) + 1) % SLEEPS.length];
    A.sleepAt = typeof A.sleep === 'number' && A.sleep ? Date.now() + A.sleep * 60000 : 0;
    audio.volume = 1;
    toast(A.sleep === 'ch' ? 'Sleep: at the end of this chapter' : A.sleep ? `Sleep in ${A.sleep} minutes` : 'Sleep timer off');
    updatePlayer();
  };
  P('.pl-list').onclick = () => api.openPanel('listen');
  prog.addEventListener('input', () => { A.dragging = true; api.paintRange(prog); P('.pl-time').textContent = `${fmt(+prog.value)} / ${fmt(audio.duration)}`; });
  prog.addEventListener('change', () => { A.dragging = false; audio.currentTime = +prog.value; A.follow = true; A.seg = -1; });

  audio.addEventListener('timeupdate', onTime);
  audio.addEventListener('play', () => { updatePlayer(); A.seg = -1; onTime(); if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing'; });
  audio.addEventListener('pause', () => { updatePlayer(); savePos(); if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused'; });
  audio.addEventListener('ended', () => {
    savePos();
    if (A.sleep === 'ch') { A.sleep = 0; updatePlayer(); toast('Sleep timer: end of chapter'); return; }
    const id = A.order[A.cur]?.id;
    if (A.cur + 1 < A.order.length && A.info.manifest.order.indexOf(A.order[A.cur + 1].id) === A.info.manifest.order.indexOf(id) + 1) loadChapter(A.cur + 1, 0, true);
    else if (['running', 'queued'].includes(A.info?.status?.state)) { A.waitingNext = id; P('.pl-title').textContent = 'Waiting for the next chapter…'; }
    else if (A.cur + 1 < A.order.length) loadChapter(A.cur + 1, 0, true);
    else toast('The end. Thanks for listening.');
  });

  function setMedia() {
    if (!('mediaSession' in navigator)) return;
    const c = A.order[A.cur];
    const cover = localStorage['lantern.cover.' + R.id];
    navigator.mediaSession.metadata = new MediaMetadata({ title: c?.title || R.title, artist: R.author || '', album: R.title, artwork: cover ? [{ src: cover, sizes: '360x540', type: 'image/jpeg' }] : [] });
    const ms = navigator.mediaSession;
    ms.setActionHandler('play', play); ms.setActionHandler('pause', pause);
    ms.setActionHandler('seekbackward', () => skip(-15)); ms.setActionHandler('seekforward', () => skip(15));
    ms.setActionHandler('previoustrack', () => chapterStep(-1)); ms.setActionHandler('nexttrack', () => chapterStep(1));
  }

  const $$ = s => [...document.querySelectorAll(s)];

  return {
    onOpen() {
      A.info = null; A.order = []; A.cur = -1; A.seg = -1; A.follow = true; A.remaking = false; draft = null;
      const saved = JSON.parse(localStorage[posKey()] || 'null'); A.rate = saved?.rate || 1;
      show(false); refresh();
    },
    onClose() {
      pause(); clearTimeout(A.poll); audio.removeAttribute('src'); audio.load();
      A.previewAudio?.pause(); show(false); A.info = null; A.order = []; A.cur = -1;
      document.querySelectorAll('.speaking').forEach(e => e.classList.remove('speaking'));
    },
    pageClick,
    onReflowBuilt() { A.seg = -1; if (!audio.paused) onTime(); },
    onPageShown() { if (!audio.paused && getS().mode === 'reflow') { A.seg = -1; onTime(); } },
    renderPanel() { refresh(); renderPanel(true); },
    toggle,
    hasAudio: () => A.order.length > 0,
  };
}

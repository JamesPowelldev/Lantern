// Lantern — custom voices: import an RVC voice model, or record yourself and train one.
// Custom voices narrate by converting a built-in reading voice into the model's voice.

const QUALITY = [
  { epochs: 100, name: 'Quick', note: 'good for a first try' },
  { epochs: 200, name: 'Standard', note: 'recommended' },
  { epochs: 350, name: 'Best', note: 'cleanest result, takes longest' },
];
const TARGET_MIN = 10, MIN_MIN = 3;
const FALLBACK_PASSAGES = [
  'The lantern swung gently in the doorway, throwing long shadows across the floor. Somewhere beyond the hill a dog barked twice, then fell silent, and the night settled back into its slow, patient rhythm.',
  'I have always believed that a good story is like a road you have never travelled. You do not know where it bends, or who you will meet, but you keep walking because you want to see what is around the next corner.',
  'Honestly? I had no idea what I was doing. None of us did. We just kept showing up every morning, making coffee, arguing about details, and somehow, by the end of the year, we had built something we were proud of.',
  'Is it raining again? I thought the forecast said clear skies all week. Well, never mind. Grab the umbrella by the door, and let us go before the shop closes. We can talk on the way.',
  'Numbers have a strange way of telling stories. Twelve hundred people, three cities, forty seven days. On paper it looks simple. In practice it was the hardest thing any of them had ever tried to do.',
];

export function initVoices({ $, el, esc, toast, kokoroVoices, getBookText, onChange, paint }) {
  const V = { list: [], installed: true, open: null, view: 'list', rec: null, poll: 0, passage: 0 };

  async function load() {
    try {
      const j = await (await fetch('/api/voices')).json();
      V.list = j.voices || []; V.installed = j.installed;
    } catch { V.list = []; }
    return V.list;
  }
  const ready = () => V.list.filter(v => v.ready);
  const nameOf = id => V.list.find(v => 'rvc:' + v.id === id)?.name;

  /* ---------- modal shell ---------- */
  const modal = el('div', 'vx'); modal.hidden = true;
  modal.innerHTML = `<div class="vx-card" role="dialog" aria-label="Your voices"><header><h3>Your voices</h3><button class="icon-btn vx-x" title="Close (Esc)"><svg class="ic"><use href="#i-close"/></svg></button></header><div class="vx-body"></div></div>`;
  document.body.appendChild(modal);
  const body = modal.querySelector('.vx-body');
  modal.addEventListener('pointerdown', e => { if (e.target === modal) close(); });
  modal.querySelector('.vx-x').onclick = close;
  addEventListener('keydown', e => {
    if (modal.hidden) return;
    e.stopPropagation();                      // keep the reader's shortcuts out of the dialog
    if (e.key === 'Escape' && !V.rec) close();
  }, true);

  async function open(view = 'list', id = null) {
    modal.hidden = false; V.view = view; V.open = id;
    await load(); render();
  }
  function close() {
    if (V.rec) stopRecording(false);
    modal.hidden = true; clearTimeout(V.poll); V.testAudio?.pause();
    onChange?.(V.list);
  }
  function go(view, id = V.open) { V.view = view; V.open = id; render(); }

  function render() {
    clearTimeout(V.poll);
    if (!V.installed) {
      body.innerHTML = `<p class="vx-p">The voice lab isn't installed yet (<code>voices/applio</code>).</p>`; return;
    }
    if (V.view === 'import') return renderImport();
    if (V.view === 'new') return renderNew();
    const v = V.list.find(x => x.id === V.open);
    if (V.view === 'voice' && v) return v.ready && v.source !== 'trained' || v.ready && V.tab !== 'studio' ? renderVoice(v) : renderStudio(v);
    renderList();
  }

  /* ---------- list ---------- */
  function stateOf(v) {
    const t = v.training;
    if (t?.state === 'running') return `<span class="vx-chip busy">Training ${t.step === 'train' ? Math.round(100 * t.epoch / t.epochs) + '%' : '…'}</span>`;
    if (v.ready) return '<span class="vx-chip ok">Ready</span>';
    if (t?.state === 'error') return '<span class="vx-chip bad">Training failed</span>';
    if (v.source === 'trained') return `<span class="vx-chip">${v.clips.length ? 'Needs training' : 'Needs recordings'}</span>`;
    return '<span class="vx-chip bad">No model file</span>';
  }
  function renderList() {
    body.innerHTML = `
      <p class="vx-p">Narrate books in any voice: import a voice model you already have, or record yourself and Lantern will learn your voice. Everything runs on this computer.</p>
      <ul class="vx-list">${V.list.map(v => `
        <li data-id="${v.id}"><div><b>${esc(v.name)}</b><small>${v.source === 'trained' ? 'Trained from recordings' : 'Imported model'}${v.ready ? '' : ''}</small></div>${stateOf(v)}<svg class="ic"><use href="#i-right"/></svg></li>`).join('') || '<li class="vx-none">No custom voices yet.</li>'}</ul>
      <div class="vx-actions">
        <button class="btn primary" id="vxNew">🎙 Create from my voice</button>
        <button class="btn" id="vxImport">Import a voice model</button>
      </div>
      <p class="vx-fine">Only use voices you have the right to use: your own, or someone who has agreed to it.</p>`;
    body.querySelectorAll('.vx-list li[data-id]').forEach(li => li.onclick = () => { V.tab = null; go('voice', li.dataset.id); });
    $('#vxNew').onclick = () => go('new');
    $('#vxImport').onclick = () => go('import');
    if (V.list.some(v => v.training?.state === 'running')) V.poll = setTimeout(async () => { await load(); if (!modal.hidden && V.view === 'list') renderList(); }, 3000);
  }

  /* ---------- import ---------- */
  function renderImport() {
    body.innerHTML = `
      <button class="link vx-back">‹ Your voices</button>
      <h4>Import a voice model</h4>
      <p class="vx-p">Lantern uses <b>RVC</b> voice models, the common format for voice changers: a <code>.pth</code> file, often with a matching <code>.index</code> file.</p>
      <label class="ab-label">Name</label><input class="vx-in" id="vxName" placeholder="e.g. Grandpa Joe" maxlength="40">
      <label class="ab-label">The voice is</label>
      <div class="seg small" id="vxGender"><button data-g="m" class="on">Lower / male</button><button data-g="f">Higher / female</button></div>
      <label class="ab-label">Model file (.pth)</label><input type="file" id="vxPth" accept=".pth">
      <label class="ab-label">Index file (.index, optional — makes it sound more like the voice)</label><input type="file" id="vxIdx" accept=".index">
      <label class="vx-consent"><input type="checkbox" id="vxOk"> I have the right to use this voice.</label>
      <button class="btn primary wide" id="vxGo" disabled>Import</button>`;
    let g = 'm';
    body.querySelector('.vx-back').onclick = () => go('list');
    body.querySelectorAll('#vxGender button').forEach(b => b.onclick = () => { g = b.dataset.g; body.querySelectorAll('#vxGender button').forEach(x => x.classList.toggle('on', x === b)); });
    const check = () => $('#vxGo').disabled = !($('#vxPth').files.length && $('#vxOk').checked);
    $('#vxPth').onchange = () => { if (!$('#vxName').value) $('#vxName').value = $('#vxPth').files[0]?.name.replace(/\.pth$/i, '').replace(/[_-]+/g, ' ').slice(0, 40) || ''; check(); };
    $('#vxOk').onchange = check;
    $('#vxGo').onclick = async () => {
      const btn = $('#vxGo'); btn.disabled = true; btn.textContent = 'Importing…';
      try {
        const v = await post('/api/voices', { name: $('#vxName').value || 'Imported voice', gender: g, source: 'imported' });
        try { await upload(v.id, 'pth', $('#vxPth').files[0]); }
        catch (e) { await fetch(`/api/voices/${v.id}`, { method: 'DELETE' }); throw e; }
        if ($('#vxIdx').files[0]) await upload(v.id, 'index', $('#vxIdx').files[0]);
        await load(); toast('Voice imported'); go('voice', v.id);
      } catch (e) { toast(e.message); btn.disabled = false; btn.textContent = 'Import'; }
    };
  }

  /* ---------- new voice from recordings ---------- */
  function renderNew() {
    body.innerHTML = `
      <button class="link vx-back">‹ Your voices</button>
      <h4>Create a voice from your recordings</h4>
      <p class="vx-p">You'll read some passages aloud (or upload recordings). About <b>${TARGET_MIN} minutes</b> of clear speech makes a good voice; ${MIN_MIN} minutes is the minimum. Then Lantern trains the voice on your graphics card.</p>
      <label class="ab-label">Name</label><input class="vx-in" id="vxName" placeholder="e.g. My voice" maxlength="40" value="My voice">
      <label class="ab-label">The voice is</label>
      <div class="seg small" id="vxGender"><button data-g="m" class="on">Lower / male</button><button data-g="f">Higher / female</button></div>
      <label class="vx-consent"><input type="checkbox" id="vxOk"> This is my own voice, or the speaker has agreed to it.</label>
      <button class="btn primary wide" id="vxGo" disabled>Continue</button>`;
    let g = 'm';
    body.querySelector('.vx-back').onclick = () => go('list');
    body.querySelectorAll('#vxGender button').forEach(b => b.onclick = () => { g = b.dataset.g; body.querySelectorAll('#vxGender button').forEach(x => x.classList.toggle('on', x === b)); });
    $('#vxOk').onchange = () => $('#vxGo').disabled = !$('#vxOk').checked;
    $('#vxGo').onclick = async () => {
      try {
        const v = await post('/api/voices', { name: $('#vxName').value || 'My voice', gender: g, source: 'trained' });
        await load(); V.tab = 'studio'; go('voice', v.id);
      } catch (e) { toast(e.message); }
    };
  }

  /* ---------- studio: record, upload, train ---------- */
  const totalSecs = v => v.clips.reduce((a, c) => a + (c.secs || 0), 0);
  const mmss = s => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
  function passages() {
    // skip the front matter (copyright pages etc.) and anything that isn't ordinary prose
    const all = getBookText?.() || [];
    const book = all.slice(Math.floor(all.length * 0.08)).filter(t => t.length > 160 && t.length < 900
      && !/https?:|www\.|\.com\b|©|ISBN|rights reserved|publish|copyright/i.test(t) && /[a-z]{3,} [a-z]{3,} [a-z]{3,}/.test(t));
    if (book.length > 8 && !V.shuffled) { V.passage = Math.floor(Math.random() * book.length); V.shuffled = true; }
    return book.length > 8 ? book : FALLBACK_PASSAGES;
  }
  function renderStudio(v) {
    const t = v.training, secs = totalSecs(v), busy = t?.state === 'running';
    const pct = Math.min(1, secs / (TARGET_MIN * 60));
    const ps = passages(); V.passage %= ps.length;
    body.innerHTML = `
      <button class="link vx-back">‹ Your voices</button>
      <h4>${esc(v.name)}${v.ready ? ' <span class="vx-chip ok">Ready</span>' : ''}</h4>
      ${v.ready ? `<div class="seg small vx-tabs"><button data-t="settings">Voice settings</button><button data-t="studio" class="on">Recordings &amp; training</button></div>` : ''}
      <div class="vx-step"><span>1</span> Record or upload your voice</div>
      <div class="vx-meter"><i style="width:${pct * 100}%"></i></div>
      <div class="vx-meta"><b>${mmss(secs)}</b> recorded · aim for ${TARGET_MIN}:00 ${secs < MIN_MIN * 60 ? `(at least ${MIN_MIN}:00)` : secs >= TARGET_MIN * 60 ? '✓' : ''}</div>
      ${busy ? '' : `
      <div class="vx-read" id="vxRead">
        <div class="vx-read-h">Read this aloud, in your normal reading voice <button class="link" id="vxNext">Another passage ›</button></div>
        <p id="vxPassage">${esc(ps[V.passage])}</p>
      </div>
      <div class="vx-rec">
        <button class="btn primary" id="vxRec">● Record</button>
        <canvas id="vxLevel" width="220" height="28"></canvas><span id="vxTime"></span>
        <label class="btn" id="vxUp">Upload audio<input type="file" accept=".wav,.mp3,.flac,.ogg,audio/wav,audio/mpeg,audio/flac,audio/ogg" multiple hidden></label>
      </div>
      <p class="vx-fine">Tips: a quiet room, the mic a hand's width away, no music or other voices. Mistakes are fine — just keep going.</p>`}
      ${v.clips.length ? `<details class="vx-clips"${v.clips.length < 6 ? ' open' : ''}><summary>${v.clips.length} recording${v.clips.length === 1 ? '' : 's'}</summary><ul>${v.clips.map(c => `
        <li><button class="link" data-play="${esc(c.name)}">▶</button><span>${esc(c.name)}</span><small>${c.secs ? mmss(c.secs) : ''}</small>${busy ? '' : `<button class="link danger" data-del="${esc(c.name)}" title="Remove">✕</button>`}</li>`).join('')}</ul></details>` : ''}
      <div class="vx-step"><span>2</span> Train the voice</div>
      ${busy ? `
        <div class="vx-train">
          <div class="vx-train-l">${esc(t.label)}${t.step === 'train' ? ` · round ${t.epoch} of ${t.epochs}` : ''}${t.eta ? ` · about ${Math.max(1, Math.round(t.eta / 60))} min left` : ''}</div>
          <div class="vx-meter"><i style="width:${trainPct(t) * 100}%"></i></div>
          <p class="vx-fine">You can close this window and keep reading — training continues in the background. Your graphics card will be busy, so narration is slower meanwhile.</p>
          <button class="btn" id="vxStop">Stop training</button>
        </div>` : `
        ${t?.state === 'error' ? `<p class="vx-err">Last training failed: ${esc(t.error || '')}</p>` : ''}
        ${t?.state === 'stopped' ? `<p class="vx-err">Training was stopped${t.error && t.error !== 'stopped' ? ': ' + esc(t.error) : ''}.</p>` : ''}
        <div class="seg small" id="vxQ">${QUALITY.map((q, i) => `<button data-i="${i}" class="${i === (V.q ?? 1) ? 'on' : ''}" title="${q.note}">${q.name}</button>`).join('')}</div>
        <div class="vx-meta" id="vxQnote"></div>
        <button class="btn primary wide" id="vxTrain" ${secs < MIN_MIN * 60 && !v.clips.some(c => !c.secs) ? 'disabled' : ''}>${v.ready ? 'Retrain with these recordings' : 'Train my voice'}</button>`}`;
    body.querySelector('.vx-back').onclick = () => go('list');
    body.querySelectorAll('.vx-tabs button').forEach(b => b.onclick = () => { V.tab = b.dataset.t; render(); });
    body.querySelectorAll('[data-play]').forEach(b => b.onclick = () => playClip(v.id, b.dataset.play, b));
    body.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
      const r = await fetch(`/api/voices/${v.id}/clip?name=${encodeURIComponent(b.dataset.del)}`, { method: 'DELETE' });
      if (r.ok) { await load(); render(); }
    });
    if (busy) {
      $('#vxStop').onclick = async () => { await fetch(`/api/voices/${v.id}/train/stop`, { method: 'POST' }); toast('Stopping…'); setTimeout(async () => { await load(); render(); }, 1500); };
      V.poll = setTimeout(async () => {
        if (modal.hidden || V.open !== v.id) return;
        await load(); const nv = V.list.find(x => x.id === v.id);
        if (nv?.ready && nv.training?.state === 'done' && t.state === 'running') { toast(`“${nv.name}” is ready`); V.tab = 'settings'; onChange?.(V.list); }
        render();
      }, 3000);
      return;
    }
    $('#vxNext').onclick = () => { V.passage++; $('#vxPassage').textContent = ps[V.passage % ps.length]; };
    $('#vxRec').onclick = () => V.rec ? stopRecording(true) : startRecording(v);
    body.querySelector('#vxUp input').onchange = async e => {
      for (const f of e.target.files) {
        try { const secs = await durationOf(f); await upload(v.id, 'clip', f, { name: f.name, secs }); }
        catch (err) { toast(`${f.name}: ${err.message}`); }
      }
      await load(); render();
    };
    const qn = () => {
      const q = QUALITY[V.q ?? 1], mins = estimateMinutes(secs, q.epochs);
      $('#vxQnote').textContent = `${q.name}: ${q.note} · about ${mins} min on your graphics card`;
    };
    body.querySelectorAll('#vxQ button').forEach(b => b.onclick = () => { V.q = +b.dataset.i; body.querySelectorAll('#vxQ button').forEach(x => x.classList.toggle('on', x === b)); qn(); });
    qn();
    $('#vxTrain').onclick = async () => {
      const btn = $('#vxTrain'); btn.disabled = true; btn.textContent = 'Starting…';
      try {
        await post(`/api/voices/${v.id}/train`, { epochs: QUALITY[V.q ?? 1].epochs });
        await load(); render();
      } catch (e) { toast(e.message); btn.disabled = false; btn.textContent = 'Train my voice'; }
    };
  }
  const trainPct = t => t.step === 'prepare' ? 0.02 : t.step === 'features' ? 0.06 : t.step === 'index' ? 0.98 : t.step === 'done' ? 1 : 0.08 + 0.9 * (t.epoch / t.epochs);
  // measured on an RTX 5070 Ti: ~7 s per round per 10 min of recordings (slower while narrating), plus setup
  const estimateMinutes = (secs, epochs) => Math.max(3, Math.round(3 + epochs * Math.max(0.4, secs / 600) * 7 / 60));

  /* ---------- recording (WAV, in the browser) ---------- */
  async function startRecording(v) {
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: false, channelCount: 1 } }); }
    catch { return toast('Microphone not available — check your browser’s permission for this page.'); }
    const ctx = new AudioContext();
    const src = ctx.createMediaStreamSource(stream);
    const node = ctx.createScriptProcessor(4096, 1, 1);
    const chunks = []; let peak = 0;
    node.onaudioprocess = e => { const d = e.inputBuffer.getChannelData(0); chunks.push(new Float32Array(d)); for (let i = 0; i < d.length; i += 16) peak = Math.max(peak, Math.abs(d[i])); };
    src.connect(node); node.connect(ctx.destination);
    V.rec = { v, stream, ctx, node, chunks, t0: Date.now() };
    $('#vxRec').textContent = '■ Stop'; $('#vxRec').classList.add('rec');
    const lv = $('#vxLevel').getContext('2d');
    const tick = () => {
      if (!V.rec) return;
      const w = 220; lv.clearRect(0, 0, w, 28);
      lv.fillStyle = peak > 0.95 ? '#c0392b' : getComputedStyle(document.body).getPropertyValue('--accent');
      lv.fillRect(0, 8, Math.min(1, peak * 1.6) * w, 12); peak *= 0.85;
      $('#vxTime').textContent = mmss((Date.now() - V.rec.t0) / 1000);
      requestAnimationFrame(tick);
    };
    tick();
  }
  async function stopRecording(save) {
    const r = V.rec; if (!r) return; V.rec = null;
    r.node.disconnect(); r.stream.getTracks().forEach(t => t.stop());
    const sr = r.ctx.sampleRate; r.ctx.close();
    if (!save) return;
    const n = r.chunks.reduce((a, c) => a + c.length, 0), pcm = new Float32Array(n);
    let o = 0; for (const c of r.chunks) { pcm.set(c, o); o += c.length; }
    const secs = n / sr;
    if (secs < 2) { toast('That recording was too short'); return render(); }
    const name = `take ${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.wav`;
    try { await upload(r.v.id, 'clip', new Blob([wav(pcm, sr)], { type: 'audio/wav' }), { name, secs }); toast(`Saved ${mmss(secs)}`); V.passage++; }
    catch (e) { toast(e.message); }
    await load(); render();
  }
  function wav(pcm, sr) {
    const b = new ArrayBuffer(44 + pcm.length * 2), d = new DataView(b);
    const s = (o, t) => [...t].forEach((c, i) => d.setUint8(o + i, c.charCodeAt(0)));
    s(0, 'RIFF'); d.setUint32(4, 36 + pcm.length * 2, true); s(8, 'WAVE'); s(12, 'fmt ');
    d.setUint32(16, 16, true); d.setUint16(20, 1, true); d.setUint16(22, 1, true); d.setUint32(24, sr, true);
    d.setUint32(28, sr * 2, true); d.setUint16(32, 2, true); d.setUint16(34, 16, true); s(36, 'data'); d.setUint32(40, pcm.length * 2, true);
    for (let i = 0; i < pcm.length; i++) d.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i])) * 0x7fff, true);
    return b;
  }
  async function durationOf(file) {
    try { const ctx = new AudioContext(); const buf = await ctx.decodeAudioData(await file.arrayBuffer()); ctx.close(); return buf.duration; }
    catch { return 0; }
  }
  function playClip(id, name, btn) {
    V.testAudio?.pause();
    V.testAudio = new Audio(`/api/voices/${id}/clip?name=${encodeURIComponent(name)}`);
    V.testAudio.play(); btn.textContent = '■'; V.testAudio.onended = V.testAudio.onpause = () => btn.textContent = '▶';
  }

  /* ---------- settings + test for a ready voice ---------- */
  function renderVoice(v) {
    const kv = kokoroVoices();
    body.innerHTML = `
      <button class="link vx-back">‹ Your voices</button>
      <h4><input class="vx-in vx-title" id="vxName" value="${esc(v.name)}" maxlength="40"> <span class="vx-chip ok">Ready</span></h4>
      ${v.source === 'trained' ? `<div class="seg small vx-tabs"><button data-t="settings" class="on">Voice settings</button><button data-t="studio">Recordings &amp; training</button></div>` : ''}
      <div class="ab-row"><button class="btn primary" id="vxTest">▶ Test this voice</button><span class="vx-meta">${v.hasIndex ? '' : 'No .index file — add one for a closer match. '}</span></div>
      <label class="ab-label">Reading voice <small>— the built-in voice that gets transformed. Pick one with a similar pitch and accent.</small></label>
      <select id="vxBase">${kv.map(([g, vs]) => `<optgroup label="${g}">${vs.map(([id, n, d]) => `<option value="${id}">${n} · ${d}</option>`).join('')}</optgroup>`).join('')}</select>
      <label class="ab-label">Pitch <output id="vxPitchOut"></output><small> — raise for a higher voice, lower for a deeper one</small></label>
      <input type="range" id="vxPitch" min="-12" max="12" step="1">
      <label class="ab-label">Likeness <output id="vxIdxOut"></output><small> — how strongly it copies the voice's character${v.hasIndex ? '' : ' (needs an .index file)'}</small></label>
      <input type="range" id="vxIdxR" min="0" max="1" step="0.05" ${v.hasIndex ? '' : 'disabled'}>
      <label class="ab-label">Clarity <output id="vxProtOut"></output><small> — protects consonants and breaths; raise it if words sound slurred</small></label>
      <input type="range" id="vxProt" min="0" max="0.5" step="0.05">
      ${v.source === 'trained' ? '' : `<label class="ab-label">Replace model files</label><div class="ab-row"><label class="btn">New .pth<input type="file" id="vxPth" accept=".pth" hidden></label><label class="btn">${v.hasIndex ? 'New' : 'Add'} .index<input type="file" id="vxIdx" accept=".index" hidden></label></div>`}
      <p class="vx-fine">Changing these settings re-narrates chapters the next time you create the audiobook with this voice.</p>
      <div class="vx-foot"><button class="link danger" id="vxDel">Delete this voice</button></div>`;
    body.querySelector('.vx-back').onclick = () => go('list');
    body.querySelectorAll('.vx-tabs button').forEach(b => b.onclick = () => { V.tab = b.dataset.t; render(); });
    const save = debounce(async patch => {
      try { const nv = await post(`/api/voices/${v.id}`, patch); Object.assign(v, nv); onChange?.(V.list); } catch (e) { toast(e.message); }
    }, 350);
    $('#vxName').onchange = () => save({ name: $('#vxName').value });
    const base = $('#vxBase'); base.value = v.base; base.onchange = () => save({ base: base.value });
    const rng = (id, out, key, fmt) => {
      const r = $(id); r.value = v[key]; const show = () => { $(out).textContent = fmt(+r.value); paint?.(r); };
      show(); r.oninput = show; r.onchange = () => save({ [key]: +r.value });
    };
    rng('#vxPitch', '#vxPitchOut', 'pitch', x => (x > 0 ? '+' : '') + x + ' semitones');
    rng('#vxIdxR', '#vxIdxOut', 'indexRate', x => Math.round(x * 100) + '%');
    rng('#vxProt', '#vxProtOut', 'protect', x => Math.round(x * 200) + '%');
    $('#vxTest').onclick = () => test(v);
    if ($('#vxPth')) $('#vxPth').onchange = async e => { try { await upload(v.id, 'pth', e.target.files[0]); toast('Model replaced'); await load(); render(); } catch (err) { toast(err.message); } };
    if ($('#vxIdx')) $('#vxIdx').onchange = async e => { try { await upload(v.id, 'index', e.target.files[0]); toast('Index added'); await load(); render(); } catch (err) { toast(err.message); } };
    $('#vxDel').onclick = async () => {
      if (!confirm(`Delete “${v.name}”?\n\nIts files are moved to voices/_removed.`)) return;
      await fetch(`/api/voices/${v.id}`, { method: 'DELETE' }); await load(); onChange?.(V.list); go('list');
    };
  }
  async function test(v) {
    const btn = $('#vxTest');
    if (V.testAudio && !V.testAudio.paused) { V.testAudio.pause(); return; }
    btn.disabled = true; btn.textContent = 'Warming up… (first time can take ~20 s)';
    const ps = passages();
    try {
      const r = await fetch('/api/tts/preview', { method: 'POST', body: JSON.stringify({ voice: 'rvc:' + v.id, speed: 1, style: 'natural', cast: false, text: ps[(V.passage++) % ps.length].slice(0, 400) }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Test failed');
      V.testAudio?.pause();
      V.testAudio = new Audio(URL.createObjectURL(await r.blob()));
      V.testAudio.play(); btn.textContent = '■ Stop';
      V.testAudio.onended = V.testAudio.onpause = () => { btn.textContent = '▶ Test this voice'; };
    } catch (e) { toast(e.message); btn.textContent = '▶ Test this voice'; }
    btn.disabled = false;
  }

  /* ---------- helpers ---------- */
  async function post(url, data) {
    const r = await fetch(url, { method: 'POST', body: JSON.stringify(data) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Something went wrong');
    return j;
  }
  async function upload(id, kind, file, extra = {}) {
    const q = new URLSearchParams({ kind, ...extra });
    const r = await fetch(`/api/voices/${id}/file?${q}`, { method: 'POST', body: file });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Upload failed');
    return j;
  }
  function debounce(f, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => f(...a), ms); }; }

  return { open, load, ready, nameOf, list: () => V.list };
}

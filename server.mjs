// Lantern — a tiny local server for the PDF reading room. No dependencies.
// Usage: node server.mjs [--open]      (then visit http://localhost:52260)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec, spawn } from 'node:child_process';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.join(ROOT, 'library');
const REMOVED = path.join(LIB, '_removed');
const PORT = Number(process.env.PORT) || 52260;
const AUDIO = path.join(LIB, '_audio');
const TTS_DIR = path.join(ROOT, 'tts');
const TTS_PY = path.join(TTS_DIR, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const TTS_PORT = 52261;
fs.mkdirSync(AUDIO, { recursive: true });

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.pdf': 'application/pdf', '.mp3': 'audio/mpeg',
};
const STATIC = ['index.html', 'css/', 'js/', 'vendor/'];

function send(res, code, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}
const json = (res, code, obj) => send(res, code, JSON.stringify(obj), 'application/json');

// Resolve a relative path inside a base folder, refusing anything that escapes it.
function inside(base, rel) {
  const p = path.resolve(base, rel);
  return p.startsWith(base + path.sep) || p === base ? p : null;
}

function serveFile(req, res, file) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range) {
      let start = range[1] ? +range[1] : st.size - +range[2];
      let end = range[1] && range[2] ? +range[2] : st.size - 1;
      if (start >= st.size || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end();
      }
      end = Math.min(end, st.size - 1);
      res.writeHead(206, { ...headers, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${st.size}` });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'Content-Length': st.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

function listLibrary() {
  return fs.readdirSync(LIB, { withFileTypes: true })
    .filter(d => d.isFile() && d.name.toLowerCase().endsWith('.pdf'))
    .map(d => { const st = fs.statSync(path.join(LIB, d.name)); return { file: d.name, size: st.size, added: st.mtimeMs }; })
    .sort((a, b) => b.added - a.added);
}

function safeName(name) {
  let base = path.basename(String(name || 'book.pdf')).replace(/[<>:"/\|?*\x00-\x1f]/g, '_').trim() || 'book.pdf';
  if (!base.toLowerCase().endsWith('.pdf')) base += '.pdf';
  let out = base, i = 2;
  while (fs.existsSync(path.join(LIB, out))) out = base.replace(/\.pdf$/i, ` (${i++}).pdf`);
  return out;
}

/* ---------------- narrator (text-to-speech) ---------------- */
let ttsProc = null, ttsStarting = null;
const ttsInstalled = () => fs.existsSync(TTS_PY) && fs.existsSync(path.join(TTS_DIR, 'models', 'kokoro-v1.0.onnx'));
async function ttsHealth() {
  try { const r = await fetch(`http://127.0.0.1:${TTS_PORT}/health`, { signal: AbortSignal.timeout(1500) }); return r.ok ? await r.json() : null; }
  catch { return null; }
}
function ensureTTS() {
  if (ttsStarting) return ttsStarting;
  ttsStarting = (async () => {
    let h = await ttsHealth();
    if (h) return h;
    if (!ttsInstalled()) throw new Error('The narrator is not installed. Run tts\\setup.bat once.');
    if (!ttsProc || ttsProc.exitCode !== null) {
      const log = fs.openSync(path.join(TTS_DIR, 'narrator.log'), 'a');
      ttsProc = spawn(TTS_PY, ['service.py'], { cwd: TTS_DIR, stdio: ['ignore', log, log], windowsHide: true });
      ttsProc.on('exit', () => { ttsProc = null; });
      console.log('Starting the narrator (first start takes a few seconds)…');
    }
    for (let i = 0; i < 240 && !h; i++) { await new Promise(r => setTimeout(r, 500)); h = await ttsHealth(); if (!ttsProc) break; }
    if (!h) throw new Error('The narrator failed to start. See tts/narrator.log');
    console.log(`Narrator ready (${h.device}).`);
    return h;
  })().finally(() => { ttsStarting = null; });
  return ttsStarting;
}
async function ttsPost(p, body) {
  await ensureTTS();
  return fetch(`http://127.0.0.1:${TTS_PORT}${p}`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
}
const stopTTS = () => { try { ttsProc?.kill(); } catch { } };
process.on('exit', stopTTS);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(sig, () => { stopTTS(); stopLab(); process.exit(0); });

/* ---------------- voice lab (custom RVC voices) ---------------- */
const VOICES_DIR = path.join(ROOT, 'voices');
const VM = path.join(VOICES_DIR, 'models');
const LAB_PY = path.join(VOICES_DIR, 'applio', 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const LAB_PORT = 52262;
let labProc = null, labStarting = null;
const labInstalled = () => fs.existsSync(LAB_PY) && fs.existsSync(path.join(VOICES_DIR, 'applio', 'rvc', 'models', 'predictors', 'rmvpe.pt'));
async function labHealth() {
  try { const r = await fetch(`http://127.0.0.1:${LAB_PORT}/health`, { signal: AbortSignal.timeout(1500) }); return r.ok ? await r.json() : null; }
  catch { return null; }
}
function ensureLab() {
  if (labStarting) return labStarting;
  labStarting = (async () => {
    let h = await labHealth();
    if (h) return h;
    if (!labInstalled()) throw new Error('The voice lab is not installed.');
    if (!labProc || labProc.exitCode !== null) {
      const log = fs.openSync(path.join(VOICES_DIR, 'voicelab.log'), 'a');
      labProc = spawn(LAB_PY, [path.join(VOICES_DIR, 'voicelab.py')], { cwd: VOICES_DIR, stdio: ['ignore', log, log], windowsHide: true });
      labProc.on('exit', () => { labProc = null; });
      console.log('Starting the voice lab…');
    }
    for (let i = 0; i < 240 && !h; i++) { await new Promise(r => setTimeout(r, 500)); h = await labHealth(); if (!labProc) break; }
    if (!h) throw new Error('The voice lab failed to start. See voices/voicelab.log');
    return h;
  })().finally(() => { labStarting = null; });
  return labStarting;
}
async function labPost(p, body) {
  await ensureLab();
  return fetch(`http://127.0.0.1:${LAB_PORT}${p}`, { method: 'POST', body: JSON.stringify(body || {}), headers: { 'Content-Type': 'application/json' } });
}
const stopLab = () => { try { labProc?.kill(); } catch { } };
process.on('exit', stopLab);
const needsLab = voice => typeof voice === 'string' && voice.startsWith('rvc:');
const AUDIO_EXT = /\.(wav|mp3|flac|ogg)$/i;
function wavSecs(f) {  // length of a WAV from its header; other formats count as unknown (0)
  try {
    const fd = fs.openSync(f, 'r'), h = Buffer.alloc(64); fs.readSync(fd, h, 0, 64, 0); fs.closeSync(fd);
    if (h.toString('latin1', 0, 4) !== 'RIFF') return 0;
    const byteRate = h.readUInt32LE(28);
    return byteRate ? Math.round((fs.statSync(f).size - 44) / byteRate * 10) / 10 : 0;
  } catch { return 0; }
}
function voiceInfo(id) {
  const d = path.join(VM, id), meta = readJSON(path.join(d, 'voice.json'));
  if (!meta) return null;
  const ds = path.join(d, 'dataset');
  const clips = fs.existsSync(ds) ? fs.readdirSync(ds).filter(f => AUDIO_EXT.test(f)).map(f => ({ name: f, secs: meta.clipSecs?.[f] ?? wavSecs(path.join(ds, f)) })) : [];
  return {
    ...meta, id,
    ready: fs.existsSync(path.join(d, 'model.pth')),
    hasIndex: fs.existsSync(path.join(d, 'model.index')),
    clips, training: readJSON(path.join(d, 'train.json')),
  };
}
const listVoices = () => fs.existsSync(VM) ? fs.readdirSync(VM).filter(f => !f.startsWith('_')).map(voiceInfo).filter(Boolean).sort((a, b) => (a.created || 0) - (b.created || 0)) : [];
function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const parts = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { reject(new Error('That file is too large')); req.destroy(); } else parts.push(c); });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}
async function apiVoices(req, res, url, p) {
  if (p === '/api/voices' && req.method === 'GET') {
    const h = await labHealth();
    const voices = listVoices();
    for (const v of voices) if (v.training?.state === 'running' && !h?.training?.includes(v.id)) v.training.state = 'stopped';
    return json(res, 200, { installed: labInstalled(), running: !!h, voices });
  }
  if (p === '/api/voices' && req.method === 'POST') {
    const body = await readBody(req);
    const name = String(body.name || '').trim().slice(0, 40) || 'My voice';
    const id = (name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'voice') + '-' + Date.now().toString(36).slice(-4);
    fs.mkdirSync(path.join(VM, id), { recursive: true });
    const meta = { name, source: body.source === 'trained' ? 'trained' : 'imported', gender: body.gender === 'f' ? 'f' : 'm',
      base: body.gender === 'f' ? 'af_heart' : 'am_michael', pitch: 0, indexRate: 0.6, protect: 0.4, mix: 1, created: Date.now() };
    fs.writeFileSync(path.join(VM, id, 'voice.json'), JSON.stringify(meta, null, 1));
    return json(res, 200, voiceInfo(id));
  }
  const m = p.match(/^\/api\/voices\/([a-z0-9][a-z0-9_-]{0,63})(\/[a-z/]+)?$/);
  if (!m || !fs.existsSync(path.join(VM, m[1], 'voice.json'))) return json(res, 404, { error: 'Unknown voice' });
  const id = m[1], sub = m[2] || '', d = path.join(VM, id);
  if (sub === '' && req.method === 'GET') return json(res, 200, voiceInfo(id));
  if (sub === '' && req.method === 'POST') {   // settings
    const body = await readBody(req), meta = readJSON(path.join(d, 'voice.json'), {});
    const num = (v, lo, hi) => Math.max(lo, Math.min(hi, +v));
    if (body.name) meta.name = String(body.name).trim().slice(0, 40);
    if (/^[ab][fm]_[a-z]+$|^x_[a-z]+$/.test(body.base || '')) meta.base = body.base;
    if (body.pitch != null) meta.pitch = Math.round(num(body.pitch, -24, 24));
    if (body.indexRate != null) meta.indexRate = num(body.indexRate, 0, 1);
    if (body.protect != null) meta.protect = num(body.protect, 0, 0.5);
    if (body.mix != null) meta.mix = num(body.mix, 0, 1);
    if (body.gender === 'f' || body.gender === 'm') meta.gender = body.gender;
    fs.writeFileSync(path.join(d, 'voice.json'), JSON.stringify(meta, null, 1));
    return json(res, 200, voiceInfo(id));
  }
  if (sub === '' && req.method === 'DELETE') {
    if ((await labHealth())?.training?.includes(id)) await labPost('/train/stop?voice=' + id);
    fs.mkdirSync(path.join(VOICES_DIR, '_removed'), { recursive: true });
    fs.renameSync(d, path.join(VOICES_DIR, '_removed', `${Date.now()}-${id}`));
    return json(res, 200, { ok: true });
  }
  if (sub === '/file' && req.method === 'POST') {
    const kind = url.searchParams.get('kind');
    if (kind === 'pth' || kind === 'index') {
      const buf = await readRaw(req, 1024 * 1024 * 1024);
      // .pth is a PyTorch file: a zip archive (or an old-style pickle); .index is a FAISS index
      if (kind === 'pth' && !(buf.subarray(0, 4).toString('latin1') === 'PK\x03\x04' || buf[0] === 0x80))
        return json(res, 400, { error: 'That file is not a PyTorch voice model (.pth).' });
      if (kind === 'index' && buf.length < 64) return json(res, 400, { error: 'That index file looks empty.' });
      fs.writeFileSync(path.join(d, kind === 'pth' ? 'model.pth' : 'model.index'), buf);
      return json(res, 200, voiceInfo(id));
    }
    if (kind === 'clip') {
      const name = path.basename(url.searchParams.get('name') || '').replace(/[^\w\- .()]/g, '_');
      if (!AUDIO_EXT.test(name)) return json(res, 400, { error: 'Use WAV, MP3, FLAC or OGG audio.' });
      const buf = await readRaw(req, 512 * 1024 * 1024);
      fs.mkdirSync(path.join(d, 'dataset'), { recursive: true });
      let out = path.join(d, 'dataset', name), k = 1;
      while (fs.existsSync(out)) out = path.join(d, 'dataset', name.replace(/(\.\w+)$/, ` (${++k})$1`));
      fs.writeFileSync(out, buf);
      const secs = +url.searchParams.get('secs');
      if (secs > 0) {
        const meta = readJSON(path.join(d, 'voice.json'), {});
        meta.clipSecs = { ...(meta.clipSecs || {}), [path.basename(out)]: Math.round(secs * 10) / 10 };
        fs.writeFileSync(path.join(d, 'voice.json'), JSON.stringify(meta, null, 1));
      }
      return json(res, 200, voiceInfo(id));
    }
    return json(res, 400, { error: 'Unknown file kind' });
  }
  if (sub === '/clip' && (req.method === 'GET' || req.method === 'DELETE')) {
    const f = inside(path.join(d, 'dataset'), url.searchParams.get('name') || '');
    if (!f || !fs.existsSync(f)) return json(res, 404, { error: 'Not found' });
    if (req.method === 'GET') return serveFile(req, res, f);
    fs.mkdirSync(path.join(VOICES_DIR, '_removed'), { recursive: true });
    fs.renameSync(f, path.join(VOICES_DIR, '_removed', `${Date.now()}-${id}-${path.basename(f)}`));
    return json(res, 200, voiceInfo(id));
  }
  if (sub === '/train' && req.method === 'POST') {
    const body = await readBody(req);
    if (!voiceInfo(id).clips.length) return json(res, 400, { error: 'Add some recordings first.' });
    const r = await labPost('/train?voice=' + id, { epochs: +body.epochs || 200 });
    return json(res, r.status, await r.json());
  }
  if (sub === '/train/stop' && req.method === 'POST') {
    if (await labHealth()) await labPost('/train/stop?voice=' + id);
    return json(res, 200, { ok: true });
  }
  return json(res, 404, { error: 'Not found' });
}

const audioName = file => path.basename(file).replace(/\.pdf$/i, '').replace(/[^\w\- .()]/g, '_').trim() || 'book';
const audioDir = file => path.join(AUDIO, audioName(file));
const readJSON = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const parts = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { reject(new Error('Too large')); req.destroy(); } else parts.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function audiobookInfo(file) {
  const d = audioDir(file);
  if (!fs.existsSync(path.join(d, 'job.json'))) return null;
  const job = readJSON(path.join(d, 'job.json'), {});
  const status = readJSON(path.join(d, 'status.json'), {}) || {};
  if (['running', 'queued'].includes(status.state) && !ttsProc && !ttsStarting) status.state = 'stopped'; // narrator not running
  return {
    file, dir: audioName(file), status,
    manifest: readJSON(path.join(d, 'manifest.json'), null),
    job: { voice: job.voice, speed: job.speed, style: job.style || 'natural', cast: job.cast !== false, chapters: (job.chapters || []).filter(c => !c.skip).map(c => ({ id: c.id, title: c.title, page: c.page, words: c.blocks.reduce((a, b) => a + b.text.split(/\s+/).length, 0) })) },
  };
}
async function apiAudio(req, res, url, p) {
  const file = url.searchParams.get('file') || '';
  if (p === '/api/tts' && req.method === 'GET') {
    const h = await ttsHealth();
    return json(res, 200, { installed: ttsInstalled(), running: !!h, device: h?.device || null });
  }
  if (p === '/api/tts/preview' && req.method === 'POST') {
    const body = await readBody(req);
    if (needsLab(body.voice)) await ensureLab();
    const r = await ttsPost('/preview', body);
    if (!r.ok) return json(res, 500, { error: 'Preview failed' });
    return send(res, 200, Buffer.from(await r.arrayBuffer()), 'audio/mpeg');
  }
  if (p === '/api/audiobooks' && req.method === 'GET') {
    const out = [];
    for (const b of listLibrary()) { const i = audiobookInfo(b.file); if (i) out.push({ file: b.file, state: i.status.state, pct: i.status.pct, ready: Object.keys(i.manifest?.chapters || {}).length }); }
    return json(res, 200, out);
  }
  if (!file || !fs.existsSync(path.join(LIB, path.basename(file)))) return json(res, 404, { error: 'Unknown book' });
  const d = audioDir(file);
  if (p === '/api/audiobook' && req.method === 'GET') return json(res, 200, audiobookInfo(file) || { none: true });
  if (p === '/api/audiobook' && req.method === 'POST') {
    const body = await readBody(req);
    if (!Array.isArray(body.chapters) || !body.chapters.some(c => !c.skip)) return json(res, 400, { error: 'No chapters chosen' });
    fs.mkdirSync(d, { recursive: true });
    const job = { file: path.basename(file), title: body.title, voice: body.voice || 'af_heart', speed: +body.speed || 1, style: ['measured', 'natural', 'dramatic'].includes(body.style) ? body.style : 'natural', cast: body.cast !== false, hideRepeats: body.hideRepeats !== false, chapters: body.chapters, created: Date.now() };
    fs.writeFileSync(path.join(d, 'job.json'), JSON.stringify(job));
    fs.writeFileSync(path.join(d, 'status.json'), JSON.stringify({ state: 'queued', total: job.chapters.filter(c => !c.skip).length, done: 0, pct: 0 }));
    if (needsLab(job.voice)) await ensureLab();
    const r = await ttsPost('/job', { dir: d });
    return json(res, r.ok ? 200 : 500, r.ok ? audiobookInfo(file) : { error: 'Could not start the narrator' });
  }
  if (p === '/api/audiobook/resume' && req.method === 'POST') {
    if (needsLab(readJSON(path.join(d, 'job.json'), {})?.voice)) await ensureLab();
    await ttsPost('/job', { dir: d }); return json(res, 200, audiobookInfo(file));
  }
  if (p === '/api/audiobook/stop' && req.method === 'POST') {
    if (await ttsHealth()) await ttsPost('/stop', { dir: d });
    return json(res, 200, { ok: true });
  }
  if (p === '/api/audiobook/open' && req.method === 'POST') {
    if (fs.existsSync(d)) exec(process.platform === 'win32' ? `explorer "${d}"` : `open "${d}"`);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/audiobook' && req.method === 'DELETE') {
    if (await ttsHealth()) await ttsPost('/stop', { dir: d });
    await new Promise(r => setTimeout(r, 800));
    if (fs.existsSync(d)) { fs.mkdirSync(REMOVED, { recursive: true }); fs.renameSync(d, path.join(REMOVED, `${Date.now()}-audio-${audioName(file)}`)); }
    return json(res, 200, { ok: true });
  }
  return json(res, 404, { error: 'Not found' });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = decodeURIComponent(url.pathname);

  if (p === '/api/library' && req.method === 'GET') return json(res, 200, listLibrary());
  if (p === '/api/tts' || p.startsWith('/api/tts/') || p.startsWith('/api/audiobook')) {
    return apiAudio(req, res, url, p).catch(e => json(res, 500, { error: e.message }));
  }
  if (p === '/api/voices' || p.startsWith('/api/voices/')) {
    return apiVoices(req, res, url, p).catch(e => json(res, 500, { error: e.message }));
  }
  if (p.startsWith('/audio/')) {
    const f = inside(AUDIO, p.slice('/audio/'.length));
    return f && f.endsWith('.mp3') ? serveFile(req, res, f) : send(res, 404, 'Not found');
  }

  if (p === '/api/upload' && req.method === 'POST') {
    const name = safeName(url.searchParams.get('name'));
    const tmp = path.join(LIB, `.${name}.part`);
    const out = fs.createWriteStream(tmp);
    req.pipe(out);
    out.on('finish', () => {
      const head = Buffer.alloc(5); const fd = fs.openSync(tmp, 'r'); fs.readSync(fd, head, 0, 5, 0); fs.closeSync(fd);
      if (head.toString('latin1') !== '%PDF-') { fs.unlinkSync(tmp); return json(res, 400, { error: 'That file is not a PDF.' }); }
      fs.renameSync(tmp, path.join(LIB, name));
      json(res, 200, { file: name });
    });
    out.on('error', e => json(res, 500, { error: e.message }));
    return;
  }

  if (p.startsWith('/api/library/') && req.method === 'DELETE') {
    // Never deletes: moves the book into library/_removed so it can be restored by hand.
    const file = inside(LIB, p.slice('/api/library/'.length));
    if (!file || path.dirname(file) !== LIB || !fs.existsSync(file)) return json(res, 404, { error: 'Not found' });
    fs.mkdirSync(REMOVED, { recursive: true });
    fs.renameSync(file, path.join(REMOVED, `${Date.now()}-${path.basename(file)}`));
    return json(res, 200, { ok: true });
  }

  if (p.startsWith('/library/')) {
    const file = inside(LIB, p.slice('/library/'.length));
    return file && path.dirname(file) === LIB ? serveFile(req, res, file) : send(res, 404, 'Not found');
  }

  const rel = p === '/' ? 'index.html' : p.slice(1);
  if (!STATIC.some(s => rel === s || rel.startsWith(s))) return send(res, 404, 'Not found');
  const file = inside(ROOT, rel);
  return file ? serveFile(req, res, file) : send(res, 404, 'Not found');
});

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://localhost:${PORT}`;
  console.log(`Lantern reading room running at ${url}`);
  console.log(`Books live in ${LIB}  (drop PDFs there or use "Add a book" in the page)`);
  if (process.argv.includes('--open')) exec(process.platform === 'win32' ? `start "" "${url}"` : `open "${url}"`);
  // Resume audiobooks that were being made when Lantern last closed.
  for (const b of listLibrary()) {
    const st = readJSON(path.join(audioDir(b.file), 'status.json'), {});
    if (st && ['running', 'queued'].includes(st.state)) {
      console.log('Resuming audiobook:', b.file);
      const v = readJSON(path.join(audioDir(b.file), 'job.json'), {})?.voice;
      (needsLab(v) ? ensureLab() : Promise.resolve()).then(() => ttsPost('/job', { dir: audioDir(b.file) })).catch(e => console.log('Narrator:', e.message));
    }
  }
});
server.on('error', e => {
  if (e.code === 'EADDRINUSE') {
    console.log(`Port ${PORT} is already in use: Lantern is probably already running. Opening it.`);
    if (process.argv.includes('--open')) exec(`start "" "http://localhost:${PORT}"`);
    setTimeout(() => process.exit(0), 1500);
  } else throw e;
});

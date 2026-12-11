// Lantern — local PDF reading room.
import * as pdfjs from '../vendor/pdf.min.mjs';
import { extractBook, reflow, pageTexts } from './textflow.js';
import { initAudio } from './audio.js';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdf.worker.min.mjs', import.meta.url).href;
const VENDOR = new URL('../vendor/', import.meta.url).href;

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ================= Settings ================= */
const DEFAULTS = {
  theme: 'paper', mono: false, invertPages: true, brightness: 100, warmth: 0, contrast: 100,
  font: 'serif', fontSize: 19, lineHeight: 1.65, measure: 64, justify: false, hideRepeats: true,
  flipAnim: true, coverAlone: true, autoHide: true, mode: 'book',
};
const FONTS = {
  serif: 'Georgia, "Iowan Old Style", Cambria, serif',
  book: '"Palatino Linotype", Palatino, "Book Antiqua", Georgia, serif',
  sans: '"Segoe UI", system-ui, -apple-system, sans-serif',
  easy: 'Verdana, "Atkinson Hyperlegible", Tahoma, sans-serif',
};
let S = { ...DEFAULTS, ...safeJSON(localStorage['lantern.settings']) };
function safeJSON(s, d = {}) { try { return s ? JSON.parse(s) : d; } catch { return d; } }
const saveSettings = () => { localStorage['lantern.settings'] = JSON.stringify(S); };

const isDark = () => S.theme === 'dusk' || S.theme === 'midnight';

function applyAppearance() {
  const root = document.documentElement;
  root.dataset.theme = S.theme;
  root.toggleAttribute('data-mono', S.mono);

  const f = [];
  let blend = 'multiply';
  if (S.mono) f.push('grayscale(1)');
  if (isDark()) {
    if (S.invertPages) { f.push('invert(1) hue-rotate(180deg)', `brightness(${S.theme === 'midnight' ? 0.72 : 0.86})`); blend = 'screen'; }
    else { f.push('brightness(.82)'); blend = 'normal'; }
  }
  if (S.contrast !== 100) f.push(`contrast(${S.contrast / 100})`);
  root.style.setProperty('--page-filter', f.join(' ') || 'none');
  root.style.setProperty('--page-blend', blend);

  $('#dim').style.opacity = ((100 - S.brightness) / 100).toFixed(2);
  $('#warm').style.opacity = (S.warmth / 100 * 0.55).toFixed(3);

  const art = $('#reflowText');
  art.style.setProperty('--rf-font', FONTS[S.font] || FONTS.serif);
  art.style.setProperty('--rf-size', S.fontSize + 'px');
  art.style.setProperty('--rf-lh', S.lineHeight);
  art.style.setProperty('--rf-measure', S.measure + 'ch');
  art.classList.toggle('justify', S.justify);

  // sync controls
  $$('#themeSwatches button').forEach(b => b.classList.toggle('on', b.dataset.theme === S.theme));
  $$('#fontSeg button').forEach(b => b.classList.toggle('on', b.dataset.font === S.font));
  $$('[data-dark-only]').forEach(e => e.hidden = !isDark());
  $$('[data-set]').forEach(inp => {
    const v = S[inp.dataset.set];
    if (inp.type === 'checkbox') inp.checked = !!v;
    else { inp.value = v; paintRange(inp); const out = inp.parentElement.querySelector('output'); if (out) out.textContent = fmtSetting(inp.dataset.set, v); }
  });
}
function fmtSetting(k, v) {
  if (k === 'brightness' || k === 'contrast' || k === 'warmth') return v + '%';
  if (k === 'fontSize') return v + 'px';
  if (k === 'lineHeight') return (+v).toFixed(2);
  if (k === 'measure') return v + 'ch';
  return v;
}
function paintRange(inp) {
  const p = ((inp.value - inp.min) / (inp.max - inp.min)) * 100;
  inp.style.setProperty('--fill', (isFinite(p) ? p : 0) + '%');
}

/* ================= Reader state ================= */
const R = {
  doc: null, file: null, id: null, title: '', author: '', num: 0, page: 1,
  sizes: [], outline: [], chapters: [], text: null, texts: null, extracting: null,
  zoom: 1, token: 0, animating: false, query: '', blocks: null, reflowBuiltFor: null,
};
const stage = $('#stage'), pagesView = $('#pagesView'), scrollView = $('#scrollView'), reflowView = $('#reflowView'), reflowText = $('#reflowText');

const progressKey = id => 'lantern.book.' + id;
const getProgress = id => safeJSON(localStorage[progressKey(id)], { page: 1, marks: [] });
function saveProgress() {
  if (!R.id) return;
  const p = getProgress(R.id);
  p.page = R.page; p.last = Date.now(); p.pct = R.num > 1 ? (R.page - 1) / (R.num - 1) : 1;
  localStorage[progressKey(R.id)] = JSON.stringify(p);
}

/* ================= Canvas rendering ================= */
const canvasCache = new Map(); // key -> Promise<HTMLCanvasElement>
const DPR = () => Math.min(window.devicePixelRatio || 1, 2.5);

async function pageSize(n) {
  if (!R.sizes[n]) {
    const p = await R.doc.getPage(n);
    const v = p.getViewport({ scale: 1 });
    R.sizes[n] = { w: v.width, h: v.height };
  }
  return R.sizes[n];
}
const knownSize = n => R.sizes[n] || R.sizes[1] || { w: 612, h: 792 };

function getCanvas(n, scale) {
  const dpr = DPR();
  const key = `${R.id}|${n}|${(scale * dpr).toFixed(3)}`;
  if (canvasCache.has(key)) { const v = canvasCache.get(key); canvasCache.delete(key); canvasCache.set(key, v); return v; }
  const doc = R.doc;
  const prom = (async () => {
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: scale * dpr });
    const c = document.createElement('canvas');
    c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
    await page.render({ canvasContext: c.getContext('2d', { alpha: false }), viewport: vp }).promise;
    return c;
  })();
  prom.catch(() => canvasCache.delete(key));
  canvasCache.set(key, prom);
  while (canvasCache.size > 28) canvasCache.delete(canvasCache.keys().next().value);
  return prom;
}

function copyCanvas(src, cssW, cssH) {
  const c = document.createElement('canvas');
  c.width = src.width; c.height = src.height;
  c.getContext('2d').drawImage(src, 0, 0);
  c.style.width = cssW + 'px'; c.style.height = cssH + 'px';
  return c;
}

function makePage(n, w, h) {
  const p = el('div', 'pg');
  p.style.width = w + 'px'; p.style.height = h + 'px';
  if (!n) p.classList.add('blank'); else p.dataset.page = n;
  return p;
}

async function fillPage(p, n, scale) {
  if (!n) return;
  const w = parseFloat(p.style.width), h = parseFloat(p.style.height);
  try {
    const src = await getCanvas(n, scale);
    const c = copyCanvas(src, w, h);
    p.replaceChildren(c);
    p.dataset.scale = scale;
    await drawHighlights(p, n, scale);
  } catch (e) { if (!String(e).includes('destroyed')) console.warn(e); }
}

function clonePage(p) {
  const c = el('div', p.className);
  c.style.cssText = p.style.cssText;
  for (const ch of p.children) {
    if (ch.tagName === 'CANVAS') c.appendChild(copyCanvas(ch, ch.style.width.replace('px', ''), ch.style.height.replace('px', '')));
    else c.appendChild(ch.cloneNode(true));
  }
  return c;
}

/* search highlights drawn over page canvases */
const measureCtx = document.createElement('canvas').getContext('2d');
measureCtx.font = '100px "Times New Roman", serif';
const measure = s => measureCtx.measureText(s).width;
async function drawHighlights(p, n, scale) {
  p.querySelectorAll('.hl').forEach(h => h.remove());
  const q = R.query.toLowerCase();
  if (!q || !R.text || !R.text[n - 1]) return;
  const page = await R.doc.getPage(n);
  const vp = page.getViewport({ scale });
  for (const line of R.text[n - 1].lines) {
    for (const [str, x, y, w, size] of line.items) {
      const low = str.toLowerCase();
      let i = low.indexOf(q);
      while (i !== -1) {
        const full = measure(str) || 1;
        const x0 = x + w * (measure(str.slice(0, i)) / full), x1 = x + w * (measure(str.slice(0, i + q.length)) / full);
        const [a, b, c, d] = vp.convertToViewportRectangle([x0, y - size * 0.25, x1, y + size * 0.9]);
        const hl = el('div', 'hl');
        Object.assign(hl.style, { left: Math.min(a, c) + 'px', top: Math.min(b, d) + 'px', width: Math.abs(c - a) + 'px', height: Math.abs(d - b) + 'px' });
        p.appendChild(hl);
        i = low.indexOf(q, i + q.length);
      }
    }
  }
}

/* ================= Spreads (book + single page) ================= */
function isTwoUp() {
  if (S.mode !== 'book' || R.num < 2) return false;
  const s = knownSize(1), ar = s.w / s.h;
  const H = pagesView.clientHeight - 52, W = pagesView.clientWidth - 52;
  return W >= 2 * H * ar * 0.78;
}
function spreadOf(p) {
  if (!isTwoUp()) return [p];
  if (S.coverAlone) {
    if (p === 1) return [0, 1];
    const l = p % 2 === 0 ? p : p - 1;
    return [l, l + 1 <= R.num ? l + 1 : 0];
  }
  const l = p % 2 === 1 ? p : p - 1;
  return [l, l + 1 <= R.num ? l + 1 : 0];
}
const firstOf = sp => sp.find(Boolean);
function nextTarget() {
  const last = Math.max(...spreadOf(R.page));
  return last < R.num ? last + 1 : null;
}
function prevTarget() {
  const first = firstOf(spreadOf(R.page));
  return first > 1 ? firstOf(spreadOf(first - 1)) : null;
}

async function buildSpread(sp) {
  const two = sp.length === 2;
  const W = pagesView.clientWidth - 52, H = pagesView.clientHeight - 52;
  const boxW = two ? W / 2 : W;
  const z = S.mode === 'single' ? R.zoom : 1;
  const ref = await pageSize(firstOf(sp));
  const items = [];
  for (const n of sp) {
    const s = n ? await pageSize(n) : ref;
    const scale = Math.min(boxW / s.w, H / s.h) * z;
    items.push({ n, scale, w: Math.round(s.w * scale), h: Math.round(s.h * scale) });
  }
  const spread = el('div', 'spread ' + (two ? 'two' : 'single'));
  items.forEach((it, i) => {
    const p = makePage(it.n, it.w, it.h);
    if (two) p.classList.add(i === 0 ? 'l' : 'r');
    it.el = p; spread.appendChild(p);
  });
  spread.style.height = Math.max(...items.map(i => i.h)) + 'px';
  spread.style.alignItems = 'center';
  return { spread, items };
}

async function renderSpread(dir = null) {
  const token = ++R.token;
  const sp = spreadOf(R.page);
  R.page = firstOf(sp);
  const { spread, items } = await buildSpread(sp);
  if (token !== R.token) return;
  pagesView.classList.toggle('zoomed', S.mode === 'single' && R.zoom > 1);

  const old = pagesView.querySelector('.spread');
  const canFlip = dir && S.flipAnim && sp.length === 2 && old && old.classList.contains('two') && !matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Render pages first (prefetched pages come straight from cache) so the turn is smooth.
  const ready = Promise.all(items.map(it => fillPage(it.el, it.n, it.scale)));
  if (canFlip) await Promise.race([ready, sleep(450)]);
  if (token !== R.token) return;

  if (canFlip) await flip(old, spread, dir, token);
  else {
    if (dir && S.flipAnim) spread.classList.add(dir === 'next' ? 'slide-next' : 'slide-prev');
    else if (!old) spread.classList.add('fade-in');
    pagesView.replaceChildren(spread);
  }
  updateChrome();
  prefetchAround(items[0]?.scale);
}

function flip(old, fresh, dir, token) {
  return new Promise(resolve => {
    R.animating = true;
    const [oL, oR] = old.querySelectorAll('.pg');
    const [nL, nR] = fresh.querySelectorAll('.pg');
    const fwd = dir === 'next';
    const lw = parseFloat(nL.style.width);
    const H = parseFloat(fresh.style.height);
    const place = (node, left) => Object.assign(node.style, { position: 'absolute', left: left + 'px', top: (H - parseFloat(node.style.height)) / 2 + 'px', zIndex: 5 });
    // The old page on the side being turned towards stays visible until the leaf lands on it.
    const stay = clonePage(fwd ? oL : oR);
    place(stay, fwd ? lw - parseFloat(stay.style.width) : lw);

    const leaf = el('div', 'leaf ' + (fwd ? 'fwd' : 'back'));
    const front = clonePage(fwd ? oR : oL), back = clonePage(fwd ? nL : nR);
    const leafW = parseFloat(front.style.width);
    Object.assign(leaf.style, { left: (fwd ? lw : lw - leafW) + 'px', width: leafW + 'px', height: H + 'px' });
    for (const [face, pg] of [['f', front], ['b', back]]) {
      const f = el('div', 'face ' + face);
      Object.assign(pg.style, { position: 'absolute', top: (H - parseFloat(pg.style.height)) / 2 + 'px', [fwd === (face === 'f') ? 'left' : 'right']: 0 });
      f.appendChild(pg); f.appendChild(el('div', 'shade')); leaf.appendChild(f);
    }
    fresh.append(stay, leaf);
    pagesView.replaceChildren(fresh);
    let finished = false;
    const done = () => {
      if (finished) return; finished = true;
      clearTimeout(t); stay.remove(); leaf.remove();
      R.animating = false; R.finishFlip = null; resolve();
    };
    const t = setTimeout(done, 1000);
    leaf.addEventListener('transitionend', e => { if (e.target === leaf) done(); });
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (token !== R.token) return done();
      leaf.classList.add('go');
      leaf.style.transform = `rotateY(${fwd ? -180 : 180}deg)`;
    }));
    R.finishFlip = done;
  });
}

function prefetchAround(scale) {
  if (!scale) return;
  const t = [nextTarget(), prevTarget()].filter(Boolean);
  for (const p of t) for (const n of spreadOf(p)) if (n) setTimeout(() => R.doc && getCanvas(n, scale).catch(() => {}), 120);
}

/* ================= Scroll mode ================= */
let scrollObs = null;
function buildScroll() {
  scrollObs?.disconnect();
  scrollView.replaceChildren();
  const W = Math.min(scrollView.clientWidth - 60, 980) * R.zoom;
  scrollObs = new IntersectionObserver(entries => {
    for (const e of entries) {
      const p = e.target, n = +p.dataset.page;
      if (e.isIntersecting) {
        if (!p.firstChild) {
          pageSize(n).then(s => {
            const w = W, h = Math.round(W * s.h / s.w);
            p.style.height = h + 'px';
            fillPage(p, n, w / s.w);
          });
        }
      } else if (p.firstChild && Math.abs(n - R.page) > 6) p.replaceChildren();
    }
  }, { root: scrollView, rootMargin: '120% 0px' });
  for (let n = 1; n <= R.num; n++) {
    const s = knownSize(n);
    const p = makePage(n, Math.round(W), Math.round(W * s.h / s.w));
    scrollView.appendChild(p); scrollObs.observe(p);
  }
  scrollToPage(R.page);
}
function scrollToPage(n) {
  const p = scrollView.children[n - 1];
  if (p) { R.lockScroll = true; scrollView.scrollTop = p.offsetTop - 20; setTimeout(() => R.lockScroll = false, 80); }
}
function pageAtScroll() {
  const kids = scrollView.children; if (!kids.length) return 1;
  const y = scrollView.scrollTop + scrollView.clientHeight * 0.35;
  let lo = 0, hi = kids.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (kids[mid].offsetTop <= y) lo = mid; else hi = mid - 1; }
  return lo + 1;
}
scrollView.addEventListener('scroll', () => {
  if (R.lockScroll || S.mode !== 'scroll') return;
  const n = pageAtScroll();
  if (n !== R.page) { R.page = n; updateChrome(); saveProgress(); }
}, { passive: true });

/* ================= Text (reflow) mode ================= */
async function ensureText() {
  if (R.text) return R.text;
  if (!R.extracting) {
    const id = R.id;
    R.extracting = extractBook(R.doc, R.id, (d, t) => {
      if (R.id !== id) return;
      R.extractPct = d / t;
      const bar = document.querySelector('.reflow-status .bar-l i'); if (bar) bar.style.width = (d / t * 100) + '%';
      const ss = $('#searchStatus'); if (ss && !R.texts) ss.textContent = `Preparing text… ${Math.round(d / t * 100)}%`;
    }).then(pages => {
      if (R.id !== id) return null;
      R.text = pages; R.texts = pageTexts(pages, S.hideRepeats);
      if (R.query) refreshHighlights();
      return pages;
    });
  }
  return R.extracting;
}

let figObs = null;
async function buildReflow() {
  const key = `${R.id}|${S.hideRepeats}`;
  if (R.reflowBuiltFor === key) { scrollReflowTo(R.page); return; }
  reflowText.innerHTML = `<div class="reflow-status">Preparing the text view…<div class="bar-l"><i style="width:${(R.extractPct || 0) * 100}%"></i></div></div>`;
  const pages = await ensureText();
  if (!pages || S.mode !== 'reflow') return;
  const blocks = reflow(pages, { hideRepeats: S.hideRepeats });
  const html = [];
  R.blocks = blocks;
  for (const [bi, b] of blocks.entries()) {
    const startMark = b.marks.find(m => m.at === 0);
    const attrs = (startMark ? ` data-page="${startMark.page}"` : '') + ` data-b="${bi}"`;
    const num = startMark ? `<span class="pgnum">${startMark.page}</span>` : '';
    if (b.type === 'img') {
      html.push(b.figure ? `<figure class="fig blk"${attrs} data-fig="${b.page}"></figure>` : `<div class="blk"${attrs}></div>`);
      continue;
    }
    if (b.type === 'brk') { html.push(`<div class="brk" data-b="${bi}">* * *</div>`); continue; }
    let text = '', pos = 0;
    for (const m of b.marks.filter(m => m.at > 0).sort((a, c) => a.at - c.at)) {
      text += esc(b.text.slice(pos, m.at)) + `<span class="pm" data-page="${m.page}"></span>`; pos = m.at;
    }
    text += esc(b.text.slice(pos));
    const cls = ['blk', b.center && 'center', b.spaced && 'spaced'].filter(Boolean).join(' ');
    html.push(`<${b.type === 'p' ? 'p' : b.type} class="${cls}"${attrs}>${num}${text}</${b.type === 'p' ? 'p' : b.type}>`);
  }
  html.push(`<p class="center" style="margin-top:3em;color:var(--muted)">— The end —</p>`);
  reflowText.innerHTML = html.join('');
  R.reflowBuiltFor = key;
  R.markers = [...reflowText.querySelectorAll('[data-page]')];

  figObs?.disconnect();
  figObs = new IntersectionObserver(es => es.forEach(async e => {
    if (!e.isIntersecting || e.target.firstChild) return;
    const n = +e.target.dataset.fig, s = await pageSize(n);
    const w = Math.min(reflowText.clientWidth - 56, (innerHeight * 0.7) * s.w / s.h);
    const p = makePage(n, Math.round(w), Math.round(w * s.h / s.w));
    e.target.appendChild(p); fillPage(p, n, w / s.w);
  }), { root: reflowView, rootMargin: '100% 0px' });
  reflowText.querySelectorAll('[data-fig]').forEach(f => figObs.observe(f));
  scrollReflowTo(R.page);
  if (R.query) refreshHighlights();
  audioUI.onReflowBuilt();
}
function markerFor(n) {
  if (!R.markers) return null;
  let best = null;
  for (const m of R.markers) { const p = +m.dataset.page; if (p <= n) best = m; else break; }
  return best;
}
function scrollReflowTo(n) {
  const m = markerFor(n); if (!m) return;
  R.lockScroll = true;
  const top = m.getBoundingClientRect().top - reflowView.getBoundingClientRect().top + reflowView.scrollTop;
  reflowView.scrollTop = Math.max(0, top - 60);
  setTimeout(() => R.lockScroll = false, 80);
}
function pageAtReflow() {
  const ms = R.markers; if (!ms?.length) return R.page;
  const limit = reflowView.getBoundingClientRect().top + reflowView.clientHeight * 0.25;
  let lo = 0, hi = ms.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (ms[mid].getBoundingClientRect().top <= limit) lo = mid; else hi = mid - 1; }
  return +ms[lo].dataset.page;
}
reflowView.addEventListener('scroll', () => {
  if (R.lockScroll || S.mode !== 'reflow') return;
  const n = pageAtReflow();
  if (n !== R.page) { R.page = n; updateChrome(); saveProgress(); }
}, { passive: true });

/* ================= Navigation ================= */
async function render(dir = null) {
  if (!R.doc) return;
  document.body.className = 'mode-' + S.mode;
  $('#reader').className = 'view mode-' + S.mode;
  pagesView.hidden = !(S.mode === 'book' || S.mode === 'single');
  scrollView.hidden = S.mode !== 'scroll';
  reflowView.hidden = S.mode !== 'reflow';
  $$('#modeSeg button').forEach(b => b.classList.toggle('on', b.dataset.mode === S.mode));
  $$('[data-reflow-only]').forEach(e => e.style.opacity = S.mode === 'reflow' ? 1 : .55);
  if (S.mode === 'scroll') { buildScroll(); updateChrome(); }
  else if (S.mode === 'reflow') { updateChrome(); await buildReflow(); }
  else await renderSpread(dir);
  saveProgress();
}

function goto(n, dir = null) {
  n = clamp(Math.round(n) || 1, 1, R.num);
  if (R.animating) R.finishFlip?.();
  if (S.mode === 'scroll') { R.page = n; scrollToPage(n); updateChrome(); saveProgress(); return; }
  if (S.mode === 'reflow') { R.page = n; scrollReflowTo(n); updateChrome(); saveProgress(); return; }
  const before = firstOf(spreadOf(R.page));
  R.page = n;
  const after = firstOf(spreadOf(n));
  if (!dir) dir = after > before ? 'jump' : after < before ? 'jump' : null;
  renderSpread(dir === 'jump' ? null : dir);
  saveProgress();
}
function next() {
  if (S.mode === 'scroll') return goto(R.page + 1);
  if (S.mode === 'reflow') return reflowView.scrollBy({ top: reflowView.clientHeight * 0.88, behavior: 'smooth' });
  const t = nextTarget(); if (t) goto(t, 'next');
}
function prev() {
  if (S.mode === 'scroll') return goto(R.page - 1);
  if (S.mode === 'reflow') return reflowView.scrollBy({ top: -reflowView.clientHeight * 0.88, behavior: 'smooth' });
  const t = prevTarget(); if (t) goto(t, 'prev');
}

/* ================= Chrome (bars, labels, scrubber) ================= */
function chapterAt(n) {
  let c = null;
  for (const ch of R.chapters) { if (ch.page <= n) c = ch; else break; }
  return c;
}
function updateChrome() {
  if (!R.doc) return;
  const sp = (S.mode === 'book' || S.mode === 'single') ? spreadOf(R.page).filter(Boolean) : [R.page];
  const lo = sp[0], hi = sp[sp.length - 1];
  $('#pageLabel').textContent = lo === hi ? `Page ${lo} of ${R.num}` : `Pages ${lo}–${hi} of ${R.num}`;
  const pct = R.num > 1 ? Math.round((hi - 1) / (R.num - 1) * 100) : 100;
  const ch = chapterAt(hi);
  const idx = ch ? R.chapters.indexOf(ch) : -1;
  const nextCh = idx >= 0 ? R.chapters[idx + 1] : R.chapters[0];
  let left = '';
  if (nextCh && nextCh.page > hi) { const k = nextCh.page - hi; left = ` · ${k} page${k === 1 ? '' : 's'} left in ${ch ? 'chapter' : 'intro'}`; }
  $('#progressLabel').textContent = `${pct}%${left}`;
  $('#chapterTitle').textContent = ch ? ch.title : (R.author || '');
  const scrub = $('#scrub');
  if (!R.scrubbing) { scrub.value = lo; paintRange(scrub); }
  $('#prevZone').disabled = !prevTarget() && S.mode !== 'scroll';
  $('#nextZone').disabled = !nextTarget() && S.mode !== 'scroll';
  const marks = getProgress(R.id).marks || [];
  $('#markBtn').classList.toggle('on', marks.some(m => sp.includes(m.page) || m.page === R.page));
  $$('#tocList li').forEach(li => li.classList.toggle('cur', ch && +li.dataset.i === R.outline.indexOf(ch)));
  $('#zoomLabel').textContent = R.zoom === 1 ? 'Fit' : Math.round(R.zoom * 100) + '%';
}
function drawScrubMarks() {
  const box = $('#scrubMarks'); box.replaceChildren();
  if (R.num < 2) return;
  const at = n => ((n - 1) / (R.num - 1) * 100) + '%';
  for (const c of R.chapters) { const i = el('i'); i.style.left = at(c.page); box.appendChild(i); }
  for (const m of getProgress(R.id).marks || []) { const i = el('i', 'bm'); i.style.left = `calc(${at(m.page)} - 1px)`; box.appendChild(i); }
}

/* ================= Contents, bookmarks, search ================= */
async function loadOutline() {
  R.outline = [];
  let ol = null;
  try { ol = await R.doc.getOutline(); } catch { }
  const resolve = async dest => {
    try {
      if (typeof dest === 'string') dest = await R.doc.getDestination(dest);
      if (!Array.isArray(dest)) return null;
      const ref = dest[0];
      if (ref && typeof ref === 'object') return (await R.doc.getPageIndex(ref)) + 1;
      if (Number.isInteger(ref)) return ref + 1;
    } catch { }
    return null;
  };
  const walk = async (items, depth) => {
    for (const it of items || []) {
      const page = await resolve(it.dest);
      if (page) R.outline.push({ title: it.title.trim(), page, depth });
      if (depth < 2) await walk(it.items, depth + 1);
    }
  };
  await walk(ol, 0);
  R.chapters = [...R.outline].sort((a, b) => a.page - b.page || a.depth - b.depth);
  const list = $('#tocList'); list.replaceChildren();
  if (!R.outline.length) { list.innerHTML = `<li class="hint">This PDF has no table of contents. Use the slider below or search to find your way.</li>`; return; }
  R.outline.forEach((o, i) => {
    const li = el('li', 'd' + o.depth, `<a><span class="t">${esc(o.title)}</span><span class="n">${o.page}</span></a>`);
    li.dataset.i = i;
    li.onclick = () => { goto(o.page); if (innerWidth < 900) closePanel(); };
    list.appendChild(li);
  });
}

function renderMarks() {
  const list = $('#markList'); list.replaceChildren();
  const marks = (getProgress(R.id).marks || []).sort((a, b) => a.page - b.page);
  if (!marks.length) { list.innerHTML = `<li class="hint" style="cursor:default">No bookmarks yet. Press <b>B</b> or the bookmark button to mark a page.</li>`; return; }
  for (const m of marks) {
    const li = el('li', '', `<span class="t">${esc(m.label)}</span><span class="n">p. ${m.page}</span><button class="x" title="Remove">✕</button>`);
    li.onclick = e => { if (e.target.classList.contains('x')) { removeMark(m.page); e.stopPropagation(); } else goto(m.page); };
    list.appendChild(li);
  }
}
function toggleMark() {
  if (!R.id) return;
  const p = getProgress(R.id); p.marks = p.marks || [];
  const sp = (S.mode === 'book' || S.mode === 'single') ? spreadOf(R.page).filter(Boolean) : [R.page];
  const existing = p.marks.find(m => sp.includes(m.page));
  if (existing) { p.marks = p.marks.filter(m => m !== existing); toast('Bookmark removed'); }
  else {
    const ch = chapterAt(R.page);
    const snippet = R.texts?.[R.page - 1]?.slice(0, 60).trim();
    p.marks.push({ page: R.page, label: (ch ? ch.title : 'Page ' + R.page) + (snippet ? ' — ' + snippet + '…' : ''), at: Date.now() });
    toast('Page bookmarked');
  }
  localStorage[progressKey(R.id)] = JSON.stringify(p);
  renderMarks(); drawScrubMarks(); updateChrome();
}
function removeMark(page) {
  const p = getProgress(R.id); p.marks = (p.marks || []).filter(m => m.page !== page);
  localStorage[progressKey(R.id)] = JSON.stringify(p); renderMarks(); drawScrubMarks(); updateChrome();
}

let searchTimer = 0;
async function runSearch() {
  const q = $('#searchInput').value.trim();
  const out = $('#searchResults'), status = $('#searchStatus');
  R.query = q.length >= 2 ? q : '';
  refreshHighlights();
  out.replaceChildren();
  if (q.length < 2) { status.textContent = q ? 'Keep typing…' : ''; return; }
  if (!R.texts) { status.textContent = 'Preparing text…'; await ensureText(); if ($('#searchInput').value.trim() !== q) return; }
  const ql = q.toLowerCase();
  let total = 0, pagesHit = 0;
  const frag = document.createDocumentFragment();
  R.texts.forEach((t, i) => {
    const low = t.toLowerCase();
    let at = low.indexOf(ql), first = true;
    while (at !== -1) {
      total++;
      if (first) pagesHit++;
      if (total <= 300) {
        const a = Math.max(0, at - 50), b = Math.min(t.length, at + q.length + 70);
        const s = (a ? '…' : '') + esc(t.slice(a, at)) + '<mark>' + esc(t.slice(at, at + q.length)) + '</mark>' + esc(t.slice(at + q.length, b)) + (b < t.length ? '…' : '');
        const ch = chapterAt(i + 1);
        const li = el('li', '', `<span class="n">Page ${i + 1}${ch ? ' · ' + esc(ch.title) : ''}</span><span class="s">${s}</span>`);
        li.onclick = () => { goto(i + 1); if (S.mode === 'reflow') setTimeout(() => focusReflowMatch(i + 1), 60); };
        frag.appendChild(li);
      }
      first = false;
      at = low.indexOf(ql, at + ql.length);
    }
  });
  out.appendChild(frag);
  status.textContent = total ? `${total} match${total === 1 ? '' : 'es'} on ${pagesHit} page${pagesHit === 1 ? '' : 's'}${total > 300 ? ' (showing first 300)' : ''}` : 'No matches';
}
function refreshHighlights() {
  // page views
  document.querySelectorAll('.pg[data-page][data-scale]').forEach(p => drawHighlights(p, +p.dataset.page, +p.dataset.scale));
  // text view (CSS Custom Highlight API)
  if (!window.CSS?.highlights) return;
  CSS.highlights.delete('lantern-search');
  if (!R.query || S.mode !== 'reflow' || !reflowText.firstChild) return;
  const q = R.query.toLowerCase(), ranges = [];
  const walker = document.createTreeWalker(reflowText, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode());) {
    const low = node.data.toLowerCase();
    for (let i = low.indexOf(q); i !== -1; i = low.indexOf(q, i + q.length)) {
      const r = new Range(); r.setStart(node, i); r.setEnd(node, i + q.length); ranges.push(r);
    }
  }
  R.reflowRanges = ranges;
  CSS.highlights.set('lantern-search', new Highlight(...ranges));
}
function focusReflowMatch(page) {
  const m = markerFor(page), nextM = markerFor(page + 1);
  if (!m || !R.reflowRanges) return;
  const r = R.reflowRanges.find(r => {
    const pos = m.compareDocumentPosition(r.startContainer);
    return pos & Node.DOCUMENT_POSITION_FOLLOWING || m.contains(r.startContainer);
  });
  if (!r) return;
  const rect = r.getBoundingClientRect();
  R.lockScroll = true;
  reflowView.scrollTop += rect.top - reflowView.getBoundingClientRect().top - reflowView.clientHeight * 0.35;
  setTimeout(() => R.lockScroll = false, 80);
  void nextM;
}

/* ================= Panels & popovers ================= */
function openPanel(tab) {
  const panel = $('#panel');
  panel.hidden = false;
  $$('.panel-tabs > button[data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  $$('.panel-body').forEach(b => b.hidden = b.dataset.body !== tab);
  R.panelTab = tab;
  if (tab === 'marks') renderMarks();
  if (tab === 'search') { $('#searchInput').focus(); $('#searchInput').select(); ensureText(); }
  if (tab === 'toc') $('#tocList li.cur')?.scrollIntoView({ block: 'center' });
  if (tab === 'listen') audioUI.renderPanel();
  showChrome();
}
function closePanel() { $('#panel').hidden = true; R.panelTab = null; }
function togglePanel(tab) { if (!$('#panel').hidden && R.panelTab === tab) closePanel(); else openPanel(tab); }
function toggleSettings(force) {
  const s = $('#settings');
  s.hidden = force === undefined ? !s.hidden : !force;
  if (!s.hidden) showChrome();
}

let toastTimer = 0;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidden = true, 1800);
}

/* auto-hide chrome while reading */
let calmTimer = 0;
function showChrome() {
  $('#reader').classList.remove('calm');
  clearTimeout(calmTimer);
  calmTimer = setTimeout(() => {
    const busy = !$('#panel').hidden || !$('#settings').hidden || R.scrubbing || document.querySelector('.bar:hover');
    if (S.autoHide && R.doc && !busy) $('#reader').classList.add('calm');
  }, 2800);
}
document.addEventListener('mousemove', e => {
  if ($('#reader').hidden) return;
  // only reveal when the pointer moves meaningfully or nears an edge
  if (Math.abs(e.movementX) + Math.abs(e.movementY) > 3 || e.clientY < 70 || e.clientY > innerHeight - 70) showChrome();
});

/* ================= Open / close ================= */
async function openBook(file) {
  closeBook(false);
  $('#library').hidden = true; $('#reader').hidden = false;
  toggleSettings(false);
  pagesView.innerHTML = '<div class="reflow-status">Opening…</div>';
  history.replaceState(null, '', '#read/' + encodeURIComponent(file));
  try {
    const task = pdfjs.getDocument({ url: '/library/' + encodeURIComponent(file), cMapUrl: VENDOR + 'cmaps/', cMapPacked: true, standardFontDataUrl: VENDOR + 'standard_fonts/' });
    R.doc = await task.promise;
  } catch (e) {
    pagesView.innerHTML = `<div class="reflow-status">Couldn't open this PDF.<br><small>${esc(e.message || e)}</small></div>`;
    return;
  }
  R.file = file;
  const lib = R.library?.find(b => b.file === file);
  R.id = file + ':' + (lib?.size ?? R.doc.numPages);
  R.num = R.doc.numPages;
  const meta = await R.doc.getMetadata().catch(() => ({}));
  R.title = meta?.info?.Title?.trim() || cleanName(file);
  R.author = meta?.info?.Author?.trim() || '';
  document.title = R.title + ' — Lantern';
  $('#bookTitle').textContent = R.title;
  const prog = getProgress(R.id);
  R.page = clamp(prog.page || 1, 1, R.num);
  R.zoom = 1;
  await pageSize(1);
  const scrub = $('#scrub'); scrub.max = R.num; scrub.value = R.page;
  await loadOutline();
  drawScrubMarks();
  pagesView.replaceChildren();
  await render();
  stage.focus();
  showChrome();
  audioUI.onOpen();
  // background: page sizes (for scroll layout) and text (for search/text view)
  const id = R.id;
  (async () => {
    await sleep(600);
    for (let n = 2; n <= R.num && R.id === id; n++) { await pageSize(n).catch(() => {}); if (n % 25 === 0) await sleep(0); }
    if (R.id === id) ensureText();
  })();
}
function closeBook(show = true) {
  audioUI.onClose();
  if (R.doc) { saveProgress(); R.doc.destroy(); }
  R.token++;
  scrollObs?.disconnect(); figObs?.disconnect();
  canvasCache.clear();
  Object.assign(R, { doc: null, file: null, id: null, sizes: [], outline: [], chapters: [], text: null, texts: null, extracting: null, extractPct: 0, query: '', reflowBuiltFor: null, markers: null, animating: false });
  pagesView.replaceChildren(); scrollView.replaceChildren(); reflowText.replaceChildren();
  window.CSS?.highlights?.delete('lantern-search');
  $('#searchInput').value = ''; $('#searchResults').replaceChildren(); $('#searchStatus').textContent = '';
  closePanel();
  if (show) {
    $('#reader').hidden = true; $('#library').hidden = false;
    document.title = 'Lantern — reading room';
    document.body.className = '';
    history.replaceState(null, '', location.pathname);
    if (document.fullscreenElement) document.exitFullscreen();
    loadLibrary();
  }
}
const cleanName = f => f.replace(/\.pdf$/i, '').replace(/^_?[a-z0-9-]+\.(com|net|org)_/i, '').replace(/[_]+/g, ' ').replace(/\s+-\s+/, ' — ').trim();

/* ================= Library ================= */
async function loadLibrary() {
  let list = [];
  try { list = await (await fetch('/api/library')).json(); } catch { toast('Could not reach the Lantern server'); }
  R.library = list;
  const shelf = $('#shelf'); shelf.replaceChildren();
  $('#emptyShelf').hidden = list.length > 0;
  const need = [];
  for (const b of list) {
    const id = b.file + ':' + b.size;
    const meta = safeJSON(localStorage['lantern.meta.' + id], null);
    const cover = localStorage['lantern.cover.' + id];
    const prog = getProgress(id);
    const card = el('div', 'card');
    card.tabIndex = 0;
    card.innerHTML = `
      <div class="cover">${cover ? `<img src="${cover}" alt="">` : `<div class="ph">${esc(meta?.title || cleanName(b.file))}</div>`}</div>
      <div class="ct">${esc(meta?.title || cleanName(b.file))}</div>
      <div class="ca">${esc(meta?.author || '')}${meta?.pages ? (meta?.author ? ' · ' : '') + meta.pages + ' pages' : ''}</div>
      <div class="meter"><i style="width:${Math.round((prog.pct || 0) * 100)}%"></i></div>
      <button class="rm" title="Remove from shelf"><svg class="ic"><use href="#i-close"/></svg></button>`;
    card.onclick = e => { if (e.target.closest('.rm')) return removeBook(b.file, meta?.title || cleanName(b.file)); openBook(b.file); };
    card.onkeydown = e => { if (e.key === 'Enter') openBook(b.file); };
    shelf.appendChild(card);
    if (!meta || !cover) need.push({ b, id, card });
  }
  renderContinue(list);
  fetch('/api/audiobooks').then(r => r.json()).then(abs => {
    for (const a of abs) {
      const card = [...shelf.children][list.findIndex(b => b.file === a.file)];
      if (!card) continue;
      const working = a.state === 'running' || a.state === 'queued';
      const badge = el('div', 'ab-badge' + (working ? ' working' : ''), `<svg class="ic"><use href="#i-headphones"/></svg>${working ? Math.round((a.pct || 0) * 100) + '%' : ''}`);
      badge.title = working ? 'Audiobook being created' : 'Audiobook available';
      card.querySelector('.cover').appendChild(badge);
    }
  }).catch(() => { });
  for (const n of need) await makeCover(n);
}
function renderContinue(list) {
  const box = $('#continue');
  const recent = list.map(b => ({ b, id: b.file + ':' + b.size })).map(x => ({ ...x, p: getProgress(x.id) }))
    .filter(x => x.p.last && x.p.pct < 0.995).sort((a, b) => b.p.last - a.p.last)[0];
  if (!recent) { box.hidden = true; return; }
  const meta = safeJSON(localStorage['lantern.meta.' + recent.id], {});
  const cover = localStorage['lantern.cover.' + recent.id];
  box.hidden = false;
  box.innerHTML = `${cover ? `<img src="${cover}" alt="">` : ''}<div><div class="k">Continue reading</div>
    <div class="t">${esc(meta.title || cleanName(recent.b.file))}</div>
    <div class="m">Page ${recent.p.page} of ${meta.pages || '?'} · ${Math.round(recent.p.pct * 100)}% read</div></div>`;
  box.onclick = () => openBook(recent.b.file);
}
async function makeCover({ b, id, card }) {
  if ($('#library').hidden) return;
  let doc;
  try {
    doc = await pdfjs.getDocument({ url: '/library/' + encodeURIComponent(b.file), cMapUrl: VENDOR + 'cmaps/', cMapPacked: true, standardFontDataUrl: VENDOR + 'standard_fonts/' }).promise;
    const meta = await doc.getMetadata().catch(() => ({}));
    const m = { title: meta?.info?.Title?.trim() || cleanName(b.file), author: meta?.info?.Author?.trim() || '', pages: doc.numPages };
    localStorage['lantern.meta.' + id] = JSON.stringify(m);
    const page = await doc.getPage(1);
    const v1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: 360 / v1.width });
    const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
    await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    const url = c.toDataURL('image/jpeg', 0.82);
    try { localStorage['lantern.cover.' + id] = url; } catch { }
    card.querySelector('.cover').innerHTML = `<img src="${url}" alt="">`;
    card.querySelector('.ct').textContent = m.title;
    card.querySelector('.ca').textContent = [m.author, m.pages + ' pages'].filter(Boolean).join(' · ');
    renderContinue(R.library || []);
  } catch (e) { console.warn('cover', b.file, e); }
  finally { doc?.destroy(); }
}
async function removeBook(file, title) {
  if (!confirm(`Remove “${title}” from your shelf?\n\nThe file is moved to library/_removed, not deleted.`)) return;
  await fetch('/api/library/' + encodeURIComponent(file), { method: 'DELETE' });
  toast('Moved to library/_removed');
  loadLibrary();
}
async function addFiles(files) {
  const pdfs = [...files].filter(f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
  if (!pdfs.length) return toast('Only PDF files can be added');
  let last = null;
  for (const f of pdfs) {
    toast(`Adding ${f.name}…`);
    const r = await fetch('/api/upload?name=' + encodeURIComponent(f.name), { method: 'POST', body: f });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { toast(j.error || 'Upload failed'); continue; }
    last = j.file;
  }
  await loadLibrary();
  if (last && pdfs.length === 1) openBook(last);
}

/* ================= Audiobooks ================= */
function visiblePages() {
  if (S.mode === 'book' || S.mode === 'single') return spreadOf(R.page).filter(Boolean);
  if (S.mode === 'scroll') return [R.page, R.page + 1];
  return [R.page];
}
const audioUI = initAudio({ R, getS: () => S, goto, ensureText, reflow, toast, chapterAt, $, el, esc, paintRange, openPanel, visiblePages });

/* ================= Wiring ================= */
$('#fileInput').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
let dragDepth = 0;
addEventListener('dragenter', e => { if (e.dataTransfer?.types.includes('Files')) { dragDepth++; $('#dropHint').hidden = false; } });
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#dropHint').hidden = true; } });
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => { e.preventDefault(); dragDepth = 0; $('#dropHint').hidden = true; if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files); });

$('#backBtn').onclick = () => closeBook();
$('#tocBtn').onclick = () => togglePanel('toc');
$('#searchBtn').onclick = () => togglePanel('search');
$('#listenBtn').onclick = () => togglePanel('listen');
$('#markBtn').onclick = toggleMark;
$('#settingsBtn').onclick = () => toggleSettings();
$('#libTheme').onclick = () => toggleSettings();
$('#settingsClose').onclick = () => toggleSettings(false);
$('#panelClose').onclick = closePanel;
$('#fullBtn').onclick = toggleFull;
$$('.panel-tabs > button[data-tab]').forEach(b => b.onclick = () => openPanel(b.dataset.tab));
$('#prevZone').onclick = e => { e.stopPropagation(); prev(); };
$('#nextZone').onclick = e => { e.stopPropagation(); next(); };
$('#zoomIn').onclick = () => setZoom(R.zoom * 1.2);
$('#zoomOut').onclick = () => setZoom(R.zoom / 1.2);
$('#zoomLabel').onclick = () => setZoom(1);
$('#searchForm').onsubmit = e => { e.preventDefault(); runSearch(); };
$('#searchInput').oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 250); };

function toggleFull() {
  if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen?.();
}
function setZoom(z) {
  if (S.mode !== 'single' && S.mode !== 'scroll') return;
  R.zoom = clamp(Math.abs(z - 1) < 0.04 ? 1 : z, 0.5, 4);
  if (S.mode === 'scroll') buildScroll(); else renderSpread();
  updateChrome();
}

$$('#modeSeg button').forEach(b => b.onclick = () => setMode(b.dataset.mode));
function setMode(m) {
  if (S.mode === m) return;
  S.mode = m; saveSettings(); R.zoom = 1;
  render();
}

$$('#themeSwatches button').forEach(b => b.onclick = () => { S.theme = b.dataset.theme; saveSettings(); applyAppearance(); });
$$('#fontSeg button').forEach(b => b.onclick = () => { S.font = b.dataset.font; saveSettings(); restyleReflow(); });
$$('[data-set]').forEach(inp => {
  const k = inp.dataset.set;
  inp.addEventListener('input', () => {
    S[k] = inp.type === 'checkbox' ? inp.checked : +inp.value;
    saveSettings();
    if (['fontSize', 'lineHeight', 'measure', 'justify'].includes(k)) restyleReflow();
    else applyAppearance();
    if (k === 'coverAlone' && R.doc && S.mode === 'book') renderSpread();
    if (k === 'hideRepeats' && R.doc) { if (R.text) R.texts = pageTexts(R.text, S.hideRepeats); if (S.mode === 'reflow') buildReflow(); }
  });
});
function restyleReflow() {
  const keep = R.page;
  applyAppearance();
  if (S.mode === 'reflow' && R.markers) requestAnimationFrame(() => scrollReflowTo(keep));
}
$('#resetSettings').onclick = () => {
  const mode = S.mode; S = { ...DEFAULTS, mode }; saveSettings(); applyAppearance();
  if (R.doc) render();
};

// Clicking the edges of a page turns it.
// With narration, clicking a word offers "Read from here" instead; blank margins still turn.
pagesView.addEventListener('click', async e => {
  if (e.target.closest('button')) return;
  if (await audioUI.pageClick(e)) return;
  if (R.zoom > 1) return;
  const x = e.clientX / innerWidth;
  if (x < 0.32) prev(); else if (x > 0.68) next();
});
// Wheel turns pages in book/page view (when not zoomed).
let wheelAcc = 0, wheelLock = 0;
pagesView.addEventListener('wheel', e => {
  if (R.zoom > 1 || e.ctrlKey) return;
  e.preventDefault();
  if (Date.now() < wheelLock) return;
  wheelAcc += e.deltaY + e.deltaX;
  if (Math.abs(wheelAcc) > 70) { wheelAcc > 0 ? next() : prev(); wheelAcc = 0; wheelLock = Date.now() + 380; }
}, { passive: false });
// Swipe on touch screens.
let touchX = null;
stage.addEventListener('pointerdown', e => { if (e.pointerType !== 'mouse') touchX = e.clientX; });
stage.addEventListener('pointerup', e => {
  if (touchX == null || S.mode === 'scroll' || S.mode === 'reflow' || R.zoom > 1) return;
  const dx = e.clientX - touchX; touchX = null;
  if (Math.abs(dx) > 50) dx < 0 ? next() : prev();
});

// Scrubber
const scrub = $('#scrub'), tip = $('#scrubTip');
scrub.addEventListener('input', () => {
  R.scrubbing = true; paintRange(scrub);
  const n = +scrub.value, ch = chapterAt(n);
  tip.hidden = false;
  tip.textContent = `Page ${n}${ch ? ' · ' + ch.title : ''}`;
  const pct = (n - 1) / Math.max(1, R.num - 1);
  tip.style.left = `calc(${pct * 100}% + ${8 - pct * 16}px)`;
});
scrub.addEventListener('change', () => { R.scrubbing = false; tip.hidden = true; goto(+scrub.value); });

// Keyboard
addEventListener('keydown', e => {
  const typing = /INPUT|TEXTAREA/.test(document.activeElement?.tagName) && document.activeElement.type !== 'range' && document.activeElement.type !== 'checkbox';
  if (e.key === 'Escape') {
    if (typing) { document.activeElement.blur(); return; }
    if (!$('#settings').hidden) return toggleSettings(false);
    if (!$('#panel').hidden) return closePanel();
    if (R.query) { $('#searchInput').value = ''; runSearch(); }
    return;
  }
  if (typing || e.ctrlKey || e.metaKey || e.altKey || $('#reader').hidden) {
    if (!typing && !$('#library').hidden && e.key.toLowerCase() === 's') toggleSettings();
    return;
  }
  const k = e.key;
  const flow = S.mode === 'scroll' || S.mode === 'reflow';
  if (k === 'ArrowRight' || k === 'PageDown' || (k === ' ' && !flow && !e.shiftKey)) { e.preventDefault(); next(); }
  else if (k === 'ArrowLeft' || k === 'PageUp' || (k === ' ' && !flow && e.shiftKey)) { e.preventDefault(); prev(); }
  else if ((k === 'ArrowDown' || k === 'ArrowUp') && !flow && R.zoom === 1) { e.preventDefault(); k === 'ArrowDown' ? next() : prev(); }
  else if (k === 'Home') { e.preventDefault(); goto(1); }
  else if (k === 'End') { e.preventDefault(); goto(R.num); }
  else if (k >= '1' && k <= '4') setMode(['book', 'single', 'scroll', 'reflow'][+k - 1]);
  else if (k === 't' || k === 'T') togglePanel('toc');
  else if (k === '/') { e.preventDefault(); openPanel('search'); }
  else if (k === 'b' || k === 'B') toggleMark();
  else if (k === 'p' || k === 'P' || k === 'k' || k === 'K') audioUI.toggle();
  else if (k === 'l' || k === 'L') togglePanel('listen');
  else if (k === 's' || k === 'S') toggleSettings();
  else if (k === 'f' || k === 'F') toggleFull();
  else if (k === '+' || k === '=') setZoom(R.zoom * 1.2);
  else if (k === '-') setZoom(R.zoom / 1.2);
  else if (k === '0') setZoom(1);
  else return;
  showChrome();
});

// Close popovers when clicking elsewhere
addEventListener('pointerdown', e => {
  const s = $('#settings');
  if (!s.hidden && !s.contains(e.target) && !e.target.closest('#settingsBtn,#libTheme')) toggleSettings(false);
});

let resizeTimer = 0;
addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (!R.doc) return;
    if (S.mode === 'scroll') buildScroll(); else if (S.mode === 'book' || S.mode === 'single') renderSpread();
  }, 160);
});
addEventListener('beforeunload', saveProgress);

/* ================= Boot ================= */
applyAppearance();
const hash = decodeURIComponent(location.hash.replace(/^#read\//, ''));
loadLibrary().then(() => { if (location.hash.startsWith('#read/') && R.library?.some(b => b.file === hash)) openBook(hash); });

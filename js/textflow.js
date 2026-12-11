// Text extraction (for search + highlight) and reflow (rebuilding paragraphs from PDF lines).

const DB_NAME = 'lantern', STORE = 'text', TEXT_VERSION = 3;

function idb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function cacheGet(key) {
  try {
    const db = await idb();
    return await new Promise(res => {
      const q = db.transaction(STORE).objectStore(STORE).get(key);
      q.onsuccess = () => res(q.result); q.onerror = () => res(undefined);
    });
  } catch { return undefined; }
}
async function cachePut(key, val) {
  try {
    const db = await idb();
    db.transaction(STORE, 'readwrite').objectStore(STORE).put(val, key);
  } catch { /* cache is optional */ }
}

/** Groups a page's text items into lines. Each line: {t, x, y, end, size, items:[[str,x,y,w,h]]} */
function pageLines(tc) {
  const lines = [];
  let cur = null;
  for (const it of tc.items) {
    if (it.str === undefined) continue;
    const size = Math.hypot(it.transform[0], it.transform[1]) || it.height || 10;
    const x = it.transform[4], y = it.transform[5];
    if (!cur || Math.abs(cur.y - y) > size * 0.45) {
      if (it.str.trim() === '' && !cur) continue;
      cur = { t: '', x, y, end: x, size, items: [], sizes: {} };
      lines.push(cur);
    }
    if (it.str) {
      // add a space if pdf.js gave two runs with a visible gap but no space
      if (cur.t && !/\s$/.test(cur.t) && !/^\s/.test(it.str) && x - cur.end > size * 0.2) cur.t += ' ';
      if (!cur.t) cur.x = x;
      cur.t += it.str;
      cur.end = Math.max(cur.end, x + it.width);
      // line size = the size most of its characters use (so a drop cap doesn't make a heading)
      const k = size.toFixed(1); cur.sizes[k] = (cur.sizes[k] || 0) + it.str.length;
      cur.size = +Object.entries(cur.sizes).sort((a, b) => b[1] - a[1])[0][0];
      cur.items.push([it.str, +x.toFixed(1), +y.toFixed(1), +it.width.toFixed(1), +size.toFixed(1)]);
    }
    if (it.hasEOL) cur = null;
  }
  return lines.filter(l => l.t.trim()).map(({ sizes, ...l }) => l);
}

/**
 * Extracts every page's lines, with an IndexedDB cache keyed by the book id.
 * onProgress(done, total) is called as pages finish.
 */
export async function extractBook(doc, bookId, onProgress) {
  const key = `${bookId}#v${TEXT_VERSION}`;
  const cached = await cacheGet(key);
  if (cached && cached.length === doc.numPages) { onProgress?.(doc.numPages, doc.numPages); return cached; }
  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const tc = await page.getTextContent();
    const vp = page.getViewport({ scale: 1 });
    pages.push({ n, w: vp.width, h: vp.height, lines: pageLines(tc) });
    page.cleanup();
    if (n % 6 === 0 || n === doc.numPages) { onProgress?.(n, doc.numPages); await new Promise(r => setTimeout(r)); }
  }
  cachePut(key, pages);
  return pages;
}

const norm = s => s.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().toLowerCase();

/** Lines that repeat on many pages (watermarks, running heads) and bare page numbers. */
export function repeatedLineSet(pages) {
  const counts = new Map();
  for (const p of pages) {
    const seen = new Set();
    for (const l of p.lines) { const k = norm(l.t); if (k.length < 90 && !seen.has(k)) { seen.add(k); counts.set(k, (counts.get(k) || 0) + 1); } }
  }
  // Long-ish repeated lines (running heads, watermarks) need fewer repeats than short ones,
  // so a repeated bit of dialogue like "No." isn't mistaken for a watermark.
  const set = new Set();
  for (const [k, c] of counts) {
    const min = k.length >= 8 ? Math.max(5, pages.length * 0.05) : Math.max(8, pages.length * 0.2);
    if (c >= min && k.replace(/[^a-z#]/g, '').length) set.add(k);
  }
  return set;
}

function mode(values, bucket = 1) {
  const m = new Map(); let best = null, bc = 0;
  for (const [v, w] of values) { const k = Math.round(v / bucket) * bucket; const c = (m.get(k) || 0) + w; m.set(k, c); if (c > bc) { bc = c; best = k; } }
  return best;
}

/**
 * Rebuilds paragraphs. Returns an array of blocks:
 *   {type:'p'|'h2'|'h3'|'brk', text, page, center?, spaced?, marks:[{page, at}]}
 * marks: page boundaries that fall inside the block (at = char offset).
 */
export function reflow(pages, { hideRepeats = true } = {}) {
  const repeats = hideRepeats ? repeatedLineSet(pages) : new Set();
  const keep = l => !(hideRepeats && (repeats.has(norm(l.t)) || /^\s*(page\s*)?\d{1,4}\s*$/i.test(l.t)));

  // Body metrics, weighted by characters.
  const all = pages.flatMap(p => p.lines.filter(keep));
  if (!all.length) return [];
  const body = mode(all.map(l => [l.size, l.t.length]), 0.5);
  const bodyLines = all.filter(l => Math.abs(l.size - body) < body * 0.1);
  const left = mode(bodyLines.map(l => [l.x, l.t.length]), 2);
  const ends = bodyLines.map(l => l.end).sort((a, b) => a - b);
  const right = ends[Math.floor(ends.length * 0.9)] || 0;
  const gaps = [];
  for (const p of pages) for (let i = 1; i < p.lines.length; i++) { const g = p.lines[i - 1].y - p.lines[i].y; if (g > 0 && g < body * 3) gaps.push([g, 1]); }
  const lineGap = mode(gaps, 0.5) || body * 1.2;
  const fullWidth = right - left;

  const blocks = [];
  let cur = null;       // current paragraph block
  let prevLine = null;  // previous kept body line (any page)

  const endsSentence = t => /[.!?…:;”"’)\]]\s*$/.test(t);
  const push = b => { blocks.push(b); return b; };

  for (const p of pages) {
    const lines = p.lines.filter(keep);
    let pageMarked = false;
    const markPage = (blk, at) => { if (!pageMarked) { blk.marks.push({ page: p.n, at }); pageMarked = true; } };

    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const text = l.t.replace(/\s+/g, ' ').trim();
      const prev = i > 0 ? lines[i - 1] : null;
      const gap = prev ? prev.y - l.y : 0;

      const centered = fullWidth > 0 && l.x > left + fullWidth * 0.12 && Math.abs((l.x + l.end) / 2 - (left + right) / 2) < fullWidth * 0.06 && text.length < 70;
      // Headings: noticeably larger than body text.
      if (l.size > body * 1.18) {
        const type = l.size > body * 1.5 ? 'h2' : 'h3';
        const last = blocks[blocks.length - 1];
        if (last && last.type === type && last.page === p.n && prev && prev.size === l.size && gap < l.size * 1.8) {
          last.text += ' ' + text;
        } else {
          const b = push({ type, text, page: p.n, marks: [], center: centered }); markPage(b, 0);
        }
        cur = null; prevLine = null;
        continue;
      }

      const indented = l.x > left + body * 0.6 && !centered;
      const bigGap = prev ? gap > lineGap * 1.6 : false;
      const sceneBreak = prev ? gap > lineGap * 3.2 : false;
      const prevShort = prevLine ? prevLine.end < right - body * 2.5 : true;
      const prevEnded = prevLine ? endsSentence(prevLine.t) : true;

      let newPara;
      if (!cur || centered || cur.center) newPara = true;
      else if (i === 0) newPara = indented || (prevShort && prevEnded);   // page boundary: continue unless signals say otherwise
      else newPara = indented || bigGap || prevShort;

      if (sceneBreak && cur && i > 0) push({ type: 'brk', text: '* * *', page: p.n, marks: [] });

      if (newPara) {
        const blk = { type: 'p', text, page: p.n, marks: [], spaced: bigGap && !sceneBreak && !indented, center: centered };
        cur = push(blk);
        markPage(cur, 0);
      } else {
        markPage(cur, cur.text.length + 1);
        // keep hyphenated compounds intact; join other line breaks with a space
        cur.text += /[-–—]$/.test(cur.text) ? text : ' ' + text;
      }
      prevLine = l;
    }
    // Pages with no kept text (images, blank) still need a marker for navigation.
    if (!pageMarked) {
      const b = push({ type: 'img', text: '', page: p.n, marks: [], figure: p.lines.length === 0 }); markPage(b, 0);
      cur = null; prevLine = null;
    }
  }
  return blocks;
}

/** Plain text per page (for search), honouring the same repeat filter. */
export function pageTexts(pages, hideRepeats = true) {
  const repeats = hideRepeats ? repeatedLineSet(pages) : new Set();
  return pages.map(p => p.lines.filter(l => !repeats.has(norm(l.t))).map(l => l.t).join(' ').replace(/\s+/g, ' '));
}

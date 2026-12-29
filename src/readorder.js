// The order a resume's text is read in. A file with two columns, or laid out in a table, can
// come out with the lines of one side mixed into the other, which would put one job's bullets
// under another. This spots those layouts and works out the text both ways, so the person can
// see which is right (see extract-worker.js); it never decides for them silently.

// One page of a PDF as rows of pieces: { x, y, w, h, str } in points, y from the bottom.
function rowsOf(items) {
  const rows = [];
  for (const it of [...items].sort((a, b) => b.y - a.y || a.x - b.x)) {
    if (!it.str.trim()) continue;
    const row = rows.find(r => Math.abs(r.y - it.y) < 3);
    if (row) row.items.push(it); else rows.push({ y: it.y, items: [it] });
  }
  for (const r of rows) r.items.sort((a, b) => a.x - b.x);
  return rows;
}
const written = items => items.reduce((out, it, i) => {
  const last = items[i - 1];
  return out + (last && it.x - (last.x + last.w) > 0.15 * (it.h || 10) && !/\s$/.test(out) ? ' ' : '') + it.str;
}, '').trim();

// Dates and places set to one side of ordinary lines aren't a column, however many there are.
const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|spring|summer|fall|autumn|winter)[a-z]*\\.?';
const DATES = new RegExp(`^(?:expected|graduat\\w+|since|class of)?\\W*(?:${MONTH}|present|current|now|ongoing|to|\\d{1,2}/|(?:19|20)\\d\\d|[\\s,'’/–—-])+$`, 'i');
const PLACE = /^(?:remote|hybrid|on-?site|[A-Z][\p{L}.' -]{1,30},\s*(?:[A-Z]{2,3}|[A-Z]\p{Ll}+(?: [A-Z]\p{Ll}+)?)(?:,\s*[A-Z][\p{L}. ]{1,24})?)$/u;
const aside = s => DATES.test(s) || PLACE.test(s) || s.split(/\s*[|·,]\s+/).every(x => DATES.test(x) || PLACE.test(x));

// Where the empty strip between two columns is, or null for a page with one.
function gutterOf(rows, width) {
  const total = rows.reduce((n, r) => n + written(r.items).length, 0);
  let best = null;
  for (let x = width * 0.2; x <= width * 0.8; x += 3) {
    let across = 0, left = 0, right = 0, leftChars = 0, rightChars = 0;
    for (const r of rows) {
      if (r.items.some(i => i.x < x - 1 && i.x + i.w > x + 1)) { across++; continue; }
      const l = written(r.items.filter(i => i.x < x)), g = written(r.items.filter(i => i.x >= x));
      if (l && !aside(l)) { left++; leftChars += l.length; }
      if (g && !aside(g)) { right++; rightChars += g.length; }
    }
    if (across > Math.max(3, rows.length * 0.15) || left < 6 || right < 6 || leftChars < total * 0.15 || rightChars < total * 0.15) continue;
    if (!best || across < best.across) best = { x, across };
  }
  return best?.x ?? null;
}

// `pages`: [{ width, items }]. The text with each column read from top to bottom, or null when
// no page has columns. A line across the whole page (a name, a heading) splits them.
export function readColumns(pages) {
  let found = false;
  const out = [];
  for (const { width, items } of pages) {
    const rows = rowsOf(items);
    const x = gutterOf(rows, width);
    if (x === null) { out.push(...rows.map(r => written(r.items))); continue; }
    found = true;
    let left = [], right = [];
    const flush = () => { out.push(...left, ...right); left = []; right = []; };
    for (const r of rows) {
      if (r.items.some(i => i.x < x - 1 && i.x + i.w > x + 1)) { flush(); out.push(written(r.items)); continue; }
      const l = written(r.items.filter(i => i.x < x)), g = written(r.items.filter(i => i.x >= x));
      if (l) left.push(l);
      if (g) right.push(g);
    }
    flush();
  }
  return found ? out.join('\n') : null;
}

// A Word file's text with its tables read down each column instead of along each row, or null
// when it has no table where that would differ. `html`: as mammoth gives it.
const plain = html => html.replace(/<li>/g, '• ').replace(/<\/(p|li|h\d|tr)>|<br ?\/?>/g, '\n').replace(/<[^>]+>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
export function readTables(html) {
  let found = false;
  const text = String(html).replace(/<table>(?:(?!<table>)[\s\S])*?<\/table>/g, table => {
    const rows = [...table.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(r => [...r[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map(c => plain(c[1]).trim()));
    const columns = Array.from({ length: Math.max(0, ...rows.map(r => r.length)) }, (_, i) => rows.map(r => r[i] ?? '').filter(Boolean));
    if (rows.filter(r => r.filter(Boolean).length > 1).length >= 2 && columns.filter(c => c.join('').length >= 60).length >= 2) found = true;
    return `<p>${columns.map(c => c.join('\n')).join('\n').replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>`;
  });
  return found ? plain(text) : null;
}

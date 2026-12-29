// A tailored resume as files: the PDF, and a Word copy to edit. nuj lays the page out itself
// rather than sending it anywhere, so it knows exactly how full the page is and can fit the
// content to it (fitDoc) instead of hoping. Body text is 11 point and stays 11 point:
// content goes before type shrinks.
//
// The Word file asks for Calibri, which nuj can't hand out. The PDF uses Carlito, a free font
// made with exactly Calibri's letter widths, so lines break at the same words in both.
//
// `doc`: { name, contact: [{ text, url? }], sections: [{ id, title, kind, entries, skills }] }
//   kind 'entries' or 'list': entries [{ id, title, right, subtitle, subright, tech, bullets }]
//   kind 'text': the same, its bullets set as plain paragraphs (a summary)
//   kind 'skills': skills [{ label, items }], one line each
//   a bullet: { id, text, bold: [phrases], priority (1 to 5, 5 goes last) }
import fs from 'node:fs';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';

const PAGE = { w: 612, h: 792 }; // US Letter, in points
const SIDE = 36;                 // half an inch left and right
const WIDTH = PAGE.w - SIDE * 2;
export const BODY = 11;
const NAME_SIZE = 20;
const LEAD = 13.4;               // Calibri's own single line spacing at 11 points
const NAME_LEAD = 25;
const BULLET_AT = 4, BULLET_TEXT = 14.4;
const RULE = 3;                  // under a heading, for its line

// How far apart things sit: from roomy to close, both of them ordinary spacing. The roomiest
// that fits the page is used.
const ROOMY = { margin: 36, section: 8, entry: 5, bullet: 1.5 };
const CLOSE = { margin: 28.8, section: 4, entry: 2, bullet: 0 }; // 0.4 inch margins
const STEPS = 10;
const spacingAt = t => Object.fromEntries(Object.keys(ROOMY).map(k => [k, CLOSE[k] + (ROOMY[k] - CLOSE[k]) * t]));

// ---- measuring with the real font --------------------------------------------------------
const require = createRequire(import.meta.url);
const FILES = { regular: '400Regular/Carlito_400Regular', bold: '700Bold/Carlito_700Bold', italic: '400Regular_Italic/Carlito_400Regular_Italic' };
const styleOf = r => (r.bold ? 'bold' : r.italic ? 'italic' : 'regular');

// Each font cut down to the letters a resume uses (Latin, with accents, and common signs),
// once. pdf-lib can trim fonts itself, but with these it drops the shapes of most letters:
// the PDF then reads back perfectly and shows almost nothing.
const LETTERS = [[0x20, 0x7e], [0xa0, 0x17f], [0x2010, 0x2026], [0x2030, 0x203a]];
const SIGNS = '€™→≈≤≥−•';
let trimmed = null;
export function trimmedFonts() {
  trimmed ??= (async () => {
    const { default: subsetFont } = await import('subset-font');
    const text = LETTERS.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => String.fromCodePoint(a + i))).join('') + SIGNS;
    const out = {};
    for (const [style, file] of Object.entries(FILES)) {
      const font = await subsetFont(fs.readFileSync(require.resolve(`@expo-google-fonts/carlito/${file}.ttf`)), text, { targetFormat: 'truetype' });
      // The reader looks a few bytes past the last letter (a space, which has no shape).
      out[style] = Buffer.concat([font, Buffer.alloc(16)]);
    }
    return out;
  })().catch(err => { trimmed = null; throw err; });
  return trimmed;
}

// The fonts in a new PDF. No joined letters ("ti" as one shape): some hiring software reads
// those back wrong, and Word doesn't use them, so widths match.
async function withFonts() {
  const [{ PDFDocument }, { default: fontkit }] = await Promise.all([import('pdf-lib'), import('@pdf-lib/fontkit')]);
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const fonts = {};
  for (const [style, bytes] of Object.entries(await trimmedFonts())) {
    fonts[style] = await pdf.embedFont(bytes, { subset: false, features: { liga: false, clig: false, dlig: false, kern: false } });
  }
  return { pdf, fonts };
}

let measuring = null; // loaded once, the first time a resume is laid out
async function loadMeasurer() {
  measuring ??= withFonts().then(({ fonts }) => {
    const known = new Set(fonts.regular.getCharacterSet());
    const widths = new Map();
    return {
      known,
      width(text, style, size = BODY) {
        const key = `${style}:${text}`;
        let w = widths.get(key);
        if (w === undefined) {
          w = fonts[style].widthOfTextAtSize(text, 1);
          if (widths.size > 20_000) widths.clear();
          widths.set(key, w);
        }
        return w * size;
      },
    };
  }).catch(err => { measuring = null; throw err; });
  return measuring;
}

// Text the font can draw: odd spaces and dashes made plain, anything else it lacks left out.
const TIDY = { ' ': ' ', ' ': ' ', ' ': ' ', '‑': '-', '‐': '-', '−': '-', '­': '' };
const drawable = (text, known) => [...String(text ?? '')].map(c => TIDY[c] ?? c).filter(c => c && known.has(c.codePointAt(0))).join('');

// ---- from the resume to rows -------------------------------------------------------------
// "Cut calls by 40% ..." with its bold phrases as runs of one style each.
export function boldRuns(text, phrases = []) {
  const marks = [];
  for (const p of phrases) {
    const at = p ? text.indexOf(p) : -1;
    if (at >= 0 && !marks.some(([a, b]) => at < b && at + p.length > a)) marks.push([at, at + p.length]);
  }
  marks.sort((a, b) => a[0] - b[0]);
  const runs = [];
  let at = 0;
  for (const [a, b] of marks) {
    if (a > at) runs.push({ text: text.slice(at, a) });
    runs.push({ text: text.slice(a, b), bold: true });
    at = b;
  }
  if (at < text.length) runs.push({ text: text.slice(at) });
  return runs;
}

const skillRuns = s => (s.label ? [{ text: `${s.label}: `, bold: true }, { text: s.items.join(', ') }] : [{ text: s.items.join(', ') }]);
const hasContent = s => (s.kind === 'skills' ? s.skills?.some(k => k.items.length) : s.entries?.length);

// Everything on the page in order, each row with the space before it. Both files are made
// from these, so they can't say different things.
function rowsOf(doc, known) {
  const p = text => drawable(text, known).replace(/\s+/g, ' ').trim();
  const runs = list => list.map(r => ({ ...r, text: drawable(r.text, known) })).filter(r => r.text);
  const rows = [{ type: 'name', runs: [{ text: p(doc.name) || 'Your Name', bold: true }], gap: 'none' }];
  const contact = (doc.contact || []).map(c => ({ text: p(c.text), url: c.url })).filter(c => c.text);
  if (contact.length) rows.push({ type: 'contact', parts: contact, gap: 'none' });
  for (const s of (doc.sections || []).filter(hasContent)) {
    rows.push({ type: 'heading', runs: [{ text: p(s.title).toUpperCase(), bold: true }], gap: 'section' });
    if (s.kind === 'skills') {
      for (const k of s.skills.filter(x => x.items.length)) rows.push({ type: 'skill', runs: runs(skillRuns(k)), gap: 'none' });
      continue;
    }
    s.entries.forEach((e, n) => {
      const gap = n ? 'entry' : 'none';
      const before = rows.length;
      if (e.title) {
        const left = [{ text: p(e.title), bold: true }, ...(e.tech ? [{ text: ' | ' }, { text: p(e.tech), italic: true }] : [])];
        rows.push({ type: 'pair', left, right: [{ text: p(e.right) }], gap });
      }
      if (e.subtitle || e.subright) rows.push({ type: 'pair', left: [{ text: p(e.subtitle), italic: true }], right: [{ text: p(e.subright), italic: true }], gap: 'none' });
      e.bullets.forEach(b => rows.push({
        type: s.kind === 'text' ? 'text' : 'bullet', id: b.id, runs: runs(boldRuns(b.text, b.bold)),
        gap: rows.length === before ? gap : 'bullet',
      }));
    });
  }
  return rows;
}

// Runs broken into lines no wider than `max`, at spaces. A word keeps the pieces of
// different styles inside it ("40%" in bold then a comma).
function wrapRuns(runs, max, m) {
  const words = [];
  let word = [];
  for (const r of runs) {
    for (const piece of r.text.split(/( )/)) {
      if (piece === ' ') { if (word.length) words.push(word); word = []; } else if (piece) word.push({ ...r, text: piece });
    }
  }
  if (word.length) words.push(word);
  const wide = w => w.reduce((n, r) => n + m.width(r.text, styleOf(r)), 0);
  const space = m.width(' ', 'regular');
  const lines = [];
  let line = null;
  for (const w of words) {
    const n = wide(w);
    if (line && line.width + space + n <= max) { line.words.push(w); line.width += space + n; } else lines.push(line = { words: [w], width: n });
  }
  return lines;
}

// Where every row goes. Returns { pages, rows (each with its lines, page and top), fill }:
// `fill` is how much of the last page is used, 0 to 1.
function layout(doc, spacing, m) {
  const top = spacing.margin, floor = PAGE.h - spacing.margin;
  const rows = rowsOf(doc, m.known);
  let y = top, page = 0;
  rows.forEach((row, i) => {
    let height = LEAD;
    if (row.type === 'name') height = NAME_LEAD;
    else if (row.type === 'contact') {
      // Contact details break between one and the next, never inside one.
      const bar = m.width(' | ', 'regular');
      row.lines = [];
      let line = null;
      for (const part of row.parts) {
        const w = m.width(part.text, 'regular');
        if (line && line.width + bar + w <= WIDTH) { line.parts.push(part); line.width += bar + w; } else row.lines.push(line = { parts: [part], width: w });
      }
      height = row.lines.length * LEAD;
    } else if (row.type === 'pair') {
      row.rightWidth = row.right.reduce((n, r) => n + m.width(r.text, styleOf(r)), 0);
      row.lines = wrapRuns(row.left, WIDTH - row.rightWidth - (row.rightWidth ? 12 : 0), m);
      height = Math.max(1, row.lines.length) * LEAD;
    } else {
      row.lines = wrapRuns(row.runs, WIDTH - (row.type === 'bullet' ? BULLET_TEXT : 0), m);
      height = row.lines.length * LEAD + (row.type === 'heading' ? RULE : 0);
    }
    const gap = row.gap === 'none' ? 0 : spacing[row.gap];
    // A heading or a job's title never sits alone at the foot of a page.
    const follows = rows[i + 1] && rows[i + 1].type !== 'heading' && (row.type === 'heading' || row.type === 'pair');
    if (y + gap + height + (follows ? LEAD : 0) > floor + 0.01 && y > top) { page++; y = top; } else y += gap;
    Object.assign(row, { page, top: y, height });
    y += height;
  });
  return { pages: page + 1, rows, fill: (y - top) / (floor - top) };
}

// ---- fitting the page ---------------------------------------------------------------------
export const isEducation = s => /educat|academic|school/i.test(s.title);
const header = ({ bullets, ...e }) => e;

// Skills lines that are too long lose their last (least relevant) items. One with no label
// is just a list, so it runs on to another line instead.
function trimSkills(doc, m) {
  const cut = [];
  for (const s of doc.sections.filter(x => x.kind === 'skills')) {
    const out = [];
    for (const k of s.skills) {
      const fits = items => skillRuns({ ...k, items }).reduce((n, r) => n + m.width(r.text, styleOf(r)), 0) <= WIDTH;
      const items = [...k.items];
      if (k.label) {
        while (items.length > 1 && !fits(items)) cut.push(items.pop());
        out.push({ ...k, items });
        continue;
      }
      while (items.length) {
        let n = items.length;
        while (n > 1 && !fits(items.slice(0, n))) n--;
        out.push({ label: '', items: items.splice(0, n) });
      }
    }
    s.skills = out;
  }
  return cut;
}

// Put something that was cut back where it was. Returns whether it could.
export function restoreCut(doc, item) {
  const section = doc.sections.find(s => s.id === item.sectionId);
  if (!section) return false;
  let entry = section.entries.find(e => e.id === item.entry.id);
  if (!entry) {
    entry = { ...structuredClone(item.entry), bullets: [] };
    section.entries.splice(Math.min(item.entryAt, section.entries.length), 0, entry);
  }
  entry.bullets.splice(Math.min(item.at, entry.bullets.length), 0, ...structuredClone(item.bullets));
  return true;
}

// Take out a bullet of an entry (or the whole entry, with no bullet given). `why`: 'space',
// 'ai' (it chose to leave it out) or 'you'.
export function takeOut(section, entry, bullet, why) {
  const entryAt = section.entries.indexOf(entry);
  const at = bullet ? entry.bullets.indexOf(bullet) : 0;
  const gone = bullet ? entry.bullets.splice(at, 1) : entry.bullets.splice(0);
  // A job or project with nothing left to say goes too. A school stays.
  if (!entry.bullets.length && !isEducation(section)) section.entries.splice(entryAt, 1);
  return { id: crypto.randomUUID(), sectionId: section.id, entry: header(entry), entryAt, at, bullets: gone, why };
}

// What to lose next: the least important bullet, sparing jobs that have few left, then
// schooling. Nothing from what the person always keeps, and no line that's `needed`.
function leastNeeded(doc, keep, needed) {
  let worst = null;
  const weigh = (s, e, b, score) => { if (!worst || score <= worst.score) worst = { s, e, b, score }; };
  for (const s of doc.sections) {
    if (s.kind === 'skills') continue;
    for (const e of s.entries) {
      if (keep.has(e.id)) continue;
      const few = e.bullets.length === 1 ? 1.5 : e.bullets.length === 2 ? 0.5 : 0;
      if (!e.bullets.length && !isEducation(s)) weigh(s, e, null, 2);
      for (const b of e.bullets) if (!needed(b)) weigh(s, e, b, (b.priority ?? 3) + few + (isEducation(s) ? 3 : 0));
    }
  }
  return worst;
}

// Fit the resume to its pages. With `trim`, the least important lines go until it fits, and
// `spare` lines (things left out that could come back) fill a page that comes out short.
// Without it only the spacing changes: after someone edits by hand, nothing of theirs goes
// without asking. Returns { doc, cut, cutSkills, spacing, pages, fill }.
export async function fitDoc(source, { pages = 1, keep = new Set(), trim = true, spare = [], needed = () => false } = {}) {
  const m = await loadMeasurer();
  const doc = structuredClone(source);
  const cutSkills = trimSkills(doc, m);
  let cut = structuredClone(spare);
  const close = () => layout(doc, spacingAt(0), m);
  if (trim) {
    while (close().pages > pages) {
      const next = leastNeeded(doc, keep, needed);
      if (!next) break;
      cut.unshift(takeOut(next.s, next.e, next.b, 'space'));
    }
    // Fill what's left with whatever still fits: the most important first, and the line that
    // only just didn't fit may give way to a shorter one.
    const importance = c => Math.max(0, ...c.bullets.map(b => b.priority ?? 3));
    for (const item of [...cut].sort((a, b) => importance(b) - importance(a))) {
      const now = close();
      if (now.pages > pages || (now.pages === pages && now.fill > 0.95)) break;
      const before = structuredClone(doc.sections);
      if (!restoreCut(doc, item)) continue;
      if (close().pages > pages) doc.sections = before;
      else cut = cut.filter(c => c.id !== item.id);
    }
  }
  let best = close(), spacing = 0;
  for (let i = STEPS; i > 0; i--) {
    const roomier = layout(doc, spacingAt(i / STEPS), m);
    if (roomier.pages > best.pages) continue;
    best = roomier;
    spacing = i / STEPS;
    break;
  }
  return { doc, cut, cutSkills, spacing, pages: best.pages, fill: Math.round(best.fill * 100) / 100 };
}

// Bullets whose last line is one short word, which wastes a line.
export async function straggling(doc) {
  const m = await loadMeasurer();
  return layout(doc, spacingAt(1), m).rows
    .filter(r => r.type === 'bullet' && r.lines.length > 1 && r.lines.at(-1).width < 40).map(r => r.id);
}

// ---- the PDF ------------------------------------------------------------------------------
const webUrl = url => (/^(https?:\/\/|mailto:)[^\s()<>]+$/i.test(url || '') ? url : null);

export async function writePdf(doc, spacing) {
  const m = await loadMeasurer();
  const [{ rgb, PDFName, PDFString }, { pdf, fonts }] = await Promise.all([import('pdf-lib'), withFonts()]);
  const plan = layout(doc, spacingAt(spacing), m);
  const pages = Array.from({ length: plan.pages }, () => pdf.addPage([PAGE.w, PAGE.h]));
  const black = rgb(0, 0, 0);
  const draw = (page, text, x, y, style, size = BODY) => text && page.drawText(text, { x, y, size, font: fonts[style], color: black });
  // Where the letters sit within a line's height.
  const base = (top, lead = LEAD) => PAGE.h - top - lead * 0.76;
  // A line of words, each stretch of one style as one piece, so it reads back with its spaces.
  const drawLine = (page, words, x, y) => {
    const pieces = [];
    words.forEach((w, i) => w.forEach((r, k) => {
      const style = styleOf(r);
      const text = i && !k ? ` ${r.text}` : r.text;
      const last = pieces.at(-1);
      if (last?.style === style) last.text += text;
      else pieces.push({ style, text });
    }));
    for (const p of pieces) { draw(page, p.text, x, y, p.style); x += m.width(p.text, p.style); }
  };
  for (const row of plan.rows) {
    const page = pages[row.page];
    if (row.type === 'name') {
      const { text } = row.runs[0];
      draw(page, text, (PAGE.w - m.width(text, 'bold', NAME_SIZE)) / 2, base(row.top, NAME_LEAD), 'bold', NAME_SIZE);
    } else if (row.type === 'contact') {
      row.lines.forEach((line, i) => {
        let x = (PAGE.w - line.width) / 2;
        const y = base(row.top + i * LEAD);
        line.parts.forEach((part, k) => {
          if (k) { draw(page, ' | ', x, y, 'regular'); x += m.width(' | ', 'regular'); }
          const w = m.width(part.text, 'regular');
          draw(page, part.text, x, y, 'regular');
          const url = webUrl(part.url);
          if (url) {
            const link = pdf.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [x, y - 3, x + w, y + 9], Border: [0, 0, 0], A: { Type: 'Action', S: 'URI', URI: PDFString.of(url) } });
            page.node.addAnnot(pdf.context.register(link));
          }
          x += w;
        });
      });
    } else if (row.type === 'pair') {
      row.lines.forEach((line, i) => drawLine(page, line.words, SIDE, base(row.top + i * LEAD)));
      const r = row.right[0];
      if (r?.text) draw(page, r.text, PAGE.w - SIDE - row.rightWidth, base(row.top), styleOf(r));
    } else {
      const x = SIDE + (row.type === 'bullet' ? BULLET_TEXT : 0);
      if (row.type === 'bullet') draw(page, '•', SIDE + BULLET_AT, base(row.top), 'regular');
      row.lines.forEach((line, i) => drawLine(page, line.words, x, base(row.top + i * LEAD)));
      if (row.type === 'heading') {
        const y = PAGE.h - row.top - LEAD - 0.5;
        page.drawLine({ start: { x: SIDE, y }, end: { x: PAGE.w - SIDE, y }, thickness: 0.6, color: black });
      }
    }
  }
  pdf.setTitle(`${doc.name || 'Resume'} - Resume`, { showInWindowTitleBar: true });
  pdf.setAuthor(doc.name || '');
  pdf.setCreator('nuj');
  pdf.catalog.set(PDFName.of('Lang'), PDFString.of('en-US'));
  return Buffer.from(await pdf.save());
}

// ---- the Word file --------------------------------------------------------------------------
// Written directly: a .docx is a zip of a few XML files, and this way the margins, line
// spacing and indents are the very ones the PDF was laid out with.
const xml = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
const twips = pt => Math.round(pt * 20);
const FONT = '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri" w:eastAsia="Calibri"/>';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const WORD_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml';

export async function writeDocx(doc, spacing) {
  const m = await loadMeasurer();
  const { default: JSZip } = await import('jszip');
  const space = spacingAt(spacing);
  const links = [];
  const run = (r, size = BODY) => `<w:r><w:rPr>${FONT}${r.bold ? '<w:b/>' : ''}${r.italic ? '<w:i/>' : ''}<w:color w:val="000000"/><w:sz w:val="${size * 2}"/><w:szCs w:val="${size * 2}"/></w:rPr><w:t xml:space="preserve">${xml(r.text)}</w:t></w:r>`;
  const para = (style, gap, extra, body, lead = LEAD) => `<w:p><w:pPr><w:pStyle w:val="${style}"/>${extra.num ?? ''}${extra.border ?? ''}${extra.tabs ?? ''}<w:spacing w:before="${twips(gap)}" w:after="${extra.after ?? 0}" w:line="${twips(lead)}" w:lineRule="exact"/>${extra.ind ?? ''}${extra.jc ?? ''}</w:pPr>${body}</w:p>`;
  const bulletIndent = `<w:ind w:left="${twips(BULLET_TEXT)}" w:hanging="${twips(BULLET_TEXT - BULLET_AT)}"/>`;
  const body = rowsOf(doc, m.known).map(row => {
    const gap = row.gap === 'none' ? 0 : space[row.gap];
    if (row.type === 'name') return para('Title', 0, { jc: '<w:jc w:val="center"/>' }, run(row.runs[0], NAME_SIZE), NAME_LEAD);
    if (row.type === 'contact') {
      const parts = row.parts.map(part => {
        const url = webUrl(part.url);
        if (!url) return run(part);
        links.push(url);
        return `<w:hyperlink r:id="link${links.length}">${run(part)}</w:hyperlink>`;
      });
      return para('Normal', 0, { jc: '<w:jc w:val="center"/>' }, parts.join(run({ text: ' | ' })));
    }
    if (row.type === 'pair') {
      const right = row.right.filter(r => r.text);
      return para('Normal', gap, { tabs: `<w:tabs><w:tab w:val="right" w:pos="${twips(WIDTH)}"/></w:tabs>` },
        row.left.filter(r => r.text).map(r => run(r)).join('') + (right.length ? `<w:r><w:tab/></w:r>${right.map(r => run(r)).join('')}` : ''));
    }
    const runs = row.runs.map(r => run(r)).join('');
    if (row.type === 'heading') return para('Heading1', gap, { border: '<w:pBdr><w:bottom w:val="single" w:sz="5" w:space="0" w:color="000000"/></w:pBdr>', after: twips(RULE) - 10 }, runs);
    if (row.type === 'bullet') return para('ListBullet', gap, { num: '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>', ind: bulletIndent }, runs);
    return para('Normal', gap, {}, runs);
  }).join('');
  const style = (id, name, extra = '', props = '') => `<w:style w:type="paragraph" ${id === 'Normal' ? 'w:default="1" ' : ''}w:styleId="${id}"><w:name w:val="${name}"/>${id === 'Normal' ? '' : '<w:basedOn w:val="Normal"/>'}<w:qFormat/><w:pPr>${extra}</w:pPr><w:rPr>${props}</w:rPr></w:style>`;
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `${HEAD}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${WORD_TYPE}.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="${WORD_TYPE}.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="${WORD_TYPE}.numbering+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`);
  zip.file('_rels/.rels', `${HEAD}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="doc" Type="${OFFICE}/officeDocument" Target="word/document.xml"/><Relationship Id="core" Type="${PACKAGE}/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`);
  zip.file('docProps/core.xml', `${HEAD}<cp:coreProperties xmlns:cp="${PACKAGE}/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${xml(doc.name || 'Resume')} - Resume</dc:title><dc:creator>${xml(doc.name)}</dc:creator></cp:coreProperties>`);
  zip.file('word/styles.xml', `${HEAD}<w:styles ${NS}><w:docDefaults><w:rPrDefault><w:rPr>${FONT}<w:sz w:val="${BODY * 2}"/><w:szCs w:val="${BODY * 2}"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:widowControl w:val="0"/><w:spacing w:before="0" w:after="0"/></w:pPr></w:pPrDefault></w:docDefaults>${style('Normal', 'Normal')}${style('Title', 'Title', '', `<w:b/><w:sz w:val="${NAME_SIZE * 2}"/>`)}${style('Heading1', 'heading 1', '<w:keepNext/><w:outlineLvl w:val="0"/>', '<w:b/>')}${style('ListBullet', 'List Bullet')}</w:styles>`);
  zip.file('word/numbering.xml', `${HEAD}<w:numbering ${NS}><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr>${bulletIndent}</w:pPr><w:rPr>${FONT}<w:sz w:val="${BODY * 2}"/></w:rPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`);
  zip.file('word/_rels/document.xml.rels', `${HEAD}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="styles" Type="${OFFICE}/styles" Target="styles.xml"/><Relationship Id="numbering" Type="${OFFICE}/numbering" Target="numbering.xml"/>${links.map((u, i) => `<Relationship Id="link${i + 1}" Type="${OFFICE}/hyperlink" Target="${xml(u)}" TargetMode="External"/>`).join('')}</Relationships>`);
  zip.file('word/document.xml', `${HEAD}<w:document ${NS}><w:body>${body}<w:sectPr><w:pgSz w:w="${PAGE.w * 20}" w:h="${PAGE.h * 20}"/><w:pgMar w:top="${twips(space.margin)}" w:right="${twips(SIDE)}" w:bottom="${twips(space.margin)}" w:left="${twips(SIDE)}" w:header="200" w:footer="200" w:gutter="0"/></w:sectPr></w:body></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// ---- reading the finished files back ---------------------------------------------------------
// What's checked is what will be sent, not the plan for it: the PDF is opened again and
// measured, and the Word file's words are compared with the PDF's.
const squash = s => [...String(s ?? '')].map(c => TIDY[c] ?? c).join('').replace(/[\s•|]+/g, '').toLowerCase();

export async function readBack(doc, pdfBytes, docxBytes) {
  const m = await loadMeasurer();
  const { getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(new Uint8Array(pdfBytes));
  const sizes = new Set();
  const rows = []; // the words on each printed line
  let text = '', inside = true, overlaps = false, bottom = PAGE.h;
  for (let n = 1; n <= pdf.numPages; n++) {
    const { items } = await (await pdf.getPage(n)).getTextContent();
    bottom = PAGE.h;
    const boxes = [];
    for (const it of items) {
      text += it.str + (it.hasEOL ? '\n' : '');
      if (!it.str?.trim()) continue;
      sizes.add(Math.round(it.height * 10) / 10);
      const x = it.transform[4], y = it.transform[5];
      if (x < SIDE - 1 || x + it.width > PAGE.w - SIDE + 1 || y < 24 || y > PAGE.h - 24) inside = false;
      // Two pieces of text on one line, one starting before the other ends.
      if (boxes.some(b => Math.abs(b.y - y) < 4 && x < b.r - 1.5 && x + it.width > b.x + 1.5)) overlaps = true;
      boxes.push({ x, y, r: x + it.width });
      const row = rows.find(r => r.page === n && Math.abs(r.y - y) < 2);
      if (row) row.text += it.str; else rows.push({ page: n, y, text: it.str });
      bottom = Math.min(bottom, y);
    }
  }
  const all = squash(text);
  const bullets = doc.sections.flatMap(s => (s.entries || []).flatMap(e => e.bullets));
  let sameWords = null;
  if (docxBytes) {
    const { default: mammoth } = await import('mammoth');
    sameWords = squash((await mammoth.extractRawText({ buffer: docxBytes })).value) === all;
  }
  const skills = doc.sections.flatMap(s => s.skills || []).filter(k => k.items.length);
  const printed = rows.map(r => squash(r.text));
  return {
    skillsOneLine: skills.every(k => { const want = squash(drawable(skillRuns(k).map(r => r.text).join(''), m.known)); return printed.some(r => r === want); }),
    pages: pdf.numPages, sizes: [...sizes].sort((a, b) => a - b), tidy: inside && !overlaps,
    // How far down the last page the words reach, between its margins.
    reach: Math.round((PAGE.h - CLOSE.margin - bottom) / (PAGE.h - CLOSE.margin * 2) * 100) / 100,
    readable: bullets.every(b => all.includes(squash(drawable(b.text, m.known)))), sameWords,
  };
}

// Email text as the rules can read it. The rules (and the checks on what the AI says) are
// written with plain apostrophes and spaces, but emails are full of curly quotes ("We’ve"),
// non-breaking spaces ("Thank you") and invisible characters that marketing tools put inside
// words. Left in, each one quietly stops a rule from matching: "We’ve received your
// application" read as no application at all.

// Curly and prime quotes, the spaces that aren't a plain space, and characters that show as nothing.
const SINGLE_QUOTES = /[\u2018\u2019\u201A\u201B\u2032\u02BC]/g;
const DOUBLE_QUOTES = /[\u201C\u201D\u201E\u201F\u2033]/g;
const ODD_SPACES = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g;
const INVISIBLE = /[\u00AD\u034F\u180E\u200B-\u200D\u2060\uFEFF]/g;

export function plainText(text) {
  return String(text ?? '')
    .replace(INVISIBLE, '')
    .replace(SINGLE_QUOTES, "'")
    .replace(DOUBLE_QUOTES, '"')
    .replace(ODD_SPACES, ' ');
}

// The named entities job emails actually use; anything else is left as written.
const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00A0',
  lsquo: '\u2018', rsquo: '\u2019', sbquo: '\u201A', ldquo: '\u201C', rdquo: '\u201D', bdquo: '\u201E',
  ndash: '\u2013', mdash: '\u2014', hellip: '\u2026', bull: '\u2022', middot: '\u00B7',
  copy: '\u00A9', reg: '\u00AE', trade: '\u2122', shy: '\u00AD', zwnj: '\u200C', zwj: '\u200D',
  ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009', laquo: '\u00AB', raquo: '\u00BB',
};

// One pass, so "&amp;lt;" becomes the text "&lt;" and not "<".
export function decodeEntities(text) {
  return text.replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z]+);/gi, (whole, name) => {
    if (name[0] !== '#') return NAMED[name.toLowerCase()] ?? whole;
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : whole;
  });
}

// An HTML email body as text. Entities are decoded after the tags are gone, so a "&lt;" in
// the text can't start a tag.
export function htmlToText(html) {
  return decodeEntities(html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/p>|<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
}

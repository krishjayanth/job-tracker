import { test } from 'node:test';
import assert from 'node:assert/strict';
import fontkit from '@pdf-lib/fontkit';
import mammoth from 'mammoth';
import { fitDoc, writePdf, writeDocx, readBack, letterFont } from '../src/resumefile.js';
import { checklist } from '../src/tailor.js';
import { fileName } from '../src/tailored.js';

// A resume in any script says the same in both files, or the checks say what's missing.
const resume = ({ name = 'Sam Example', title = 'Experience', job = 'Harbor Labs', lines = ['Fixed 12 bugs'], skills = ['Python'] } = {}) => ({
  name, contact: [{ text: 'sam@example.com' }],
  sections: [
    { id: 's1', title, kind: 'entries', skills: [], entries: [{ id: 'e1', title: job, right: '2026', subtitle: 'Intern', subright: '', tech: '', bullets: lines.map((text, i) => ({ id: `t${i}`, text, bold: [], sources: [], priority: 3, state: 'same' })) }] },
    { id: 's2', title: 'Skills', kind: 'skills', entries: [], skills: [{ label: 'Languages', items: skills }] },
  ],
});
async function files(doc) {
  const { spacing } = await fitDoc(doc);
  const [pdf, docx] = [await writePdf(doc, spacing), await writeDocx(doc, spacing)];
  const found = await readBack(doc, pdf, docx);
  const checks = Object.fromEntries(checklist({ doc, cut: [], keep: [], always: [], conflicts: [], proofread: true }, found).map(c => [c.id, c]));
  return { pdf, docx, found, checks, word: (await mammoth.extractRawText({ buffer: docx })).value };
}

const SCRIPTS = {
  Chinese: resume({ name: '李小明 Sam Li', title: '工作经验', job: '东京实验室', lines: ['在東京 led a team of 5，把加载时间减少了40%'], skills: ['中文', '日本語', 'Python'] }),
  Japanese: resume({ name: '山田 太郎', title: '職務経歴', lines: ['東京オフィスで「検索」機能を開発し、利用者を1,200人に増やしました。'], skills: ['日本語', 'カタカナ'] }),
  Korean: resume({ name: '김민준', title: '경력', lines: ['서울에서 Redis 캐시로 API 호출을 40% 줄였습니다'], skills: ['한국어'] }),
  'Greek and Cyrillic': resume({ name: 'Ελένη Παππά', title: 'Опыт работы', lines: ['Сократила время загрузки на 45% в Αθήνα'], skills: ['Русский', 'Ελληνικά'] }),
  Greek: resume({ name: 'Γιώργος Παπαδόπουλος', title: 'Επαγγελματική εμπειρία και σπουδές', lines: ['Βοήθησα 300 πελάτες', 'ΕΡΓΑΣΊΑ στην Αθήνα', 'Έργο για φοιτητές'], skills: ['Ελληνικά'] }),
  'text copied from other files': resume({ lines: ['\uf0b7 Ran a course for 10〜20人、5～6件 at ⼀ time', '‣ Wrote ﬁve ofﬁce guides — “quickly”'] }),
  accents: resume({ name: 'Zoë Nguyễn-Łukasz', title: 'Expérience', lines: ['Déployé à São Paulo, İstanbul & Gdańsk', 'Cafe\u0301 app for 300 people'], skills: ['Français', 'Tiếng Việt'] }),
};
for (const [script, doc] of Object.entries(SCRIPTS)) {
  test(`${script}: names, headings, bullets and skills are all in both files`, async () => {
    const { found, checks, word } = await files(doc);
    assert.deepEqual(found.lost, []);
    for (const id of ['size', 'tidy', 'readable', 'letters', 'word', 'skills']) assert.equal(checks[id].status, 'pass', `${id}: ${checks[id].note}`);
    for (const text of [doc.name, ...doc.sections[1].skills[0].items]) assert.ok(word.normalize('NFC').includes(text), text);
  });
}

test('letters no font here has fail the checks and are named, and the Word file still has them', async () => {
  const { found, checks, word } = await files(resume({ name: 'سارة Example', lines: ['Shipped 🚀 fast'], skills: ['العربية', 'Python'] }));
  assert.deepEqual(found.lost.map(x => x.where), ['your name', 'a line under "Harbor Labs"', 'your skills']);
  assert.deepEqual([checks.letters.status, checks.readable.status, checks.word.status], ['fail', 'fail', 'fail']);
  assert.match(checks.letters.note, /"سارة" in your name/);
  assert.ok(word.includes('سارة Example') && word.includes('🚀') && word.includes('العربية'));
});

test('the Word file keeps what joins letters, and the PDF is not failed for it', async () => {
  const persian = 'می\u200cخواهم';
  assert.ok((await files(resume({ lines: [persian] }))).word.includes(persian));
  const { found } = await files(resume({ lines: ['Fast\ufe0f and te\u200cst'] }));
  assert.deepEqual([found.lost, found.readable, found.sameWords], [[], true, true]);
});

test('the check compares with what was written, not what the font kept', async () => {
  // Files made for a resume that lost a letter on the way are caught by the original.
  const kept = resume({ name: 'Li', lines: ['Worked in '] });
  const { spacing } = await fitDoc(kept);
  const found = await readBack(resume({ name: '李 Li', lines: ['Worked in 東京'] }), await writePdf(kept, spacing), await writeDocx(kept, spacing));
  assert.equal(found.readable, false);
});

test('text with no spaces is broken across lines, inside the margins', async () => {
  const long = '利用者の声を聞きながら検索機能を改善し、'.repeat(12);
  const { found, checks } = await files(resume({ lines: [long] }));
  assert.equal(found.tidy, true);
  assert.equal(checks.readable.status, 'pass');
});

test('every added letter has a shape, in regular and bold', async () => {
  for (const [family, letters] of [['sc', '李東京ひカ、。'], ['kr', '김한서울']]) {
    for (const style of ['regular', 'bold']) {
      const font = fontkit.create(await letterFont(family, style, letters));
      for (const c of letters) assert.ok(font.glyphForCodePoint(c.codePointAt(0)).path.commands.length, `${family} ${style} "${c}" is blank`);
    }
  }
  const greek = fontkit.create(await letterFont('greek', 'bold', 'ΩΑ'));
  for (const c of 'ΩΑ') assert.ok(greek.glyphForCodePoint(c.codePointAt(0)).path.commands.length, c);
});

test('the file is named after the person in their own script', () => {
  assert.equal(fileName({ doc: { name: '김민준' }, company: 'Contoso' }, 'pdf'), '김민준_Contoso.pdf');
  assert.equal(fileName({ doc: { name: 'Zoë Nguyễn' }, company: '' }, 'pdf'), 'Zoe_Nguyen.pdf');
});

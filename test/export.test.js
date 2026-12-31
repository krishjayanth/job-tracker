import { test } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { buildWorkbook } from '../src/export.js';

const applications = [
  { company: 'Contoso', role: 'Engineer', jobId: 'R-1', status: 'interview', appliedAt: '2026-10-01T12:00:00.000Z',
    lastActivity: '2026-10-05T12:00:00.000Z', source: 'gmail', url: 'https://example.com/job', notes: 'Ask about the team',
    events: [
      { stage: 'applied', date: '2026-10-01T12:00:00.000Z', messageId: 'm1', subject: 'Thanks for applying', from: 'jobs@example.com' },
      { stage: 'interview', date: '2026-10-05T12:00:00.000Z', messageId: 'm2', subject: 'Let&#39;s talk', from: 'jobs@example.com' },
    ] },
  { company: 'Fabrikam', role: 'Analyst', jobId: '', status: 'applied', appliedAt: '2026-10-02T12:00:00.000Z',
    lastActivity: '2026-10-02T12:00:00.000Z', source: 'manual', url: 'javascript:alert(1)', notes: '',
    events: [{ stage: 'applied', date: '2026-10-02T12:00:00.000Z', manual: true }] },
];

test('the Excel export opens, with a row for each application and each event', async () => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await buildWorkbook(applications));
  const apps = wb.getWorksheet('Applications'), timeline = wb.getWorksheet('Timeline');
  assert.equal(apps.rowCount, 3);
  assert.deepEqual(['A2', 'B2', 'C2', 'D2', 'G2', 'H2', 'I2', 'K2'].map(c => apps.getCell(c).value),
    ['Contoso', 'Engineer', 'R-1', 'Interview', "Let's talk", 2, 'Gmail', 'Ask about the team']);
  assert.equal(apps.getCell('J2').hyperlink, 'https://example.com/job');
  assert.equal(apps.getCell('J3').hyperlink, undefined, 'only web links can be clicked');
  assert.equal(timeline.rowCount, 4);
  assert.equal(timeline.getCell('D3').value, 'Applied (set by you)', 'newest first');
});

// Excel has no time zones: a cell shows the date and time it was given. 8:30 PM in Chicago
// is already tomorrow in UTC, so writing UTC put evening applications on the wrong day.
const EVENING = '2026-10-02T01:30:15.000Z';
const evening = [{ ...applications[0], appliedAt: EVENING, lastActivity: '2027-01-05T05:59:00.000Z',
  events: [{ stage: 'applied', date: EVENING, messageId: 'm1', subject: 'Thanks for applying' }] }];
const cells = async options => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await buildWorkbook(evening, options));
  const apps = wb.getWorksheet('Applications');
  return [apps.getCell('E2'), apps.getCell('F2'), wb.getWorksheet('Timeline').getCell('A2')].map(c => c.value.toISOString());
};

test('the Excel export shows dates and times where you are, like the page does', async () => {
  assert.deepEqual(await cells({ timeZone: 'America/Chicago' }),
    ['2026-10-01T20:30:15.000Z', '2027-01-04T23:59:00.000Z', '2026-10-01T20:30:15.000Z'], 'behind UTC, in summer and winter time');
  assert.deepEqual(await cells({ timeZone: 'Asia/Kolkata' }),
    ['2026-10-02T07:00:15.000Z', '2027-01-05T11:29:00.000Z', '2026-10-02T07:00:15.000Z'], 'ahead of UTC');
});

test('the Excel export still opens when the time zone is missing or unknown', async () => {
  for (const timeZone of [null, undefined, 'Mars/Olympus']) assert.equal((await cells({ timeZone })).length, 3);
});

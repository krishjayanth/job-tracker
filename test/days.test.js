import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// "Due in 3 days" once counted 24-hour blocks and rounded up, so an assessment due at the end
// of the day after tomorrow said 3 days, then "Due tomorrow" the next morning: a day less than
// it promised. Days are counted on the calendar, as people do.

// The page's own scripts, at a fixed time in a fixed place. Whatever they ask of the page
// itself is answered by a stand-in that accepts anything.
function pageAt(now, timeZone) {
  process.env.TZ = timeZone;
  const anything = new Proxy(function () {}, {
    get: (_, key) => (key === Symbol.toPrimitive ? () => '' : key === Symbol.iterator ? () => [][Symbol.iterator]() : anything),
    set: () => true, apply: () => anything, construct: () => anything,
  });
  const context = vm.createContext({ document: anything, window: anything, location: anything, localStorage: anything,
    getComputedStyle: anything, matchMedia: anything, addEventListener: anything, ResizeObserver: anything, IntersectionObserver: anything });
  vm.runInContext(`{ const at = ${new Date(now).getTime()}, Real = Date;
    globalThis.Date = class extends Real { constructor(...a) { super(...(a.length ? a : [at])); } static now() { return at; } }; }`, context);
  for (const name of ['core', 'dashboard', 'calendar', 'drawer']) {
    const code = fs.readFileSync(`public/js/${name}.js`, 'utf8');
    vm.runInContext(code, context, { filename: `${name}.js` });
  }
  return expression => vm.runInContext(expression, context);
}
const zone = process.env.TZ;
test.afterEach(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });

const due = (page, at) => page(`dueInfo(new Date('${at}').toISOString())`);

test('a deadline counts the days on the calendar, whatever time it is now', () => {
  for (const time of ['00:10', '09:00', '23:30']) {
    const page = pageAt(`2026-10-05T${time}:00-05:00`, 'America/Chicago');
    const says = day => due(page, `2026-10-${day}T23:59`).text;
    assert.equal(says('05'), 'Due today', time);
    assert.equal(says('06'), 'Due tomorrow', time);
    assert.equal(says('07'), 'Due in 2 days', time);
    assert.equal(says('08'), 'Due in 3 days', time);
  }
});

test('a deadline with a time of day counts the same way', () => {
  const page = pageAt('2026-10-05T18:00:00-05:00', 'America/Chicago');
  assert.equal(due(page, '2026-10-07T09:00').text, 'Due in 2 days');
  assert.equal(due(page, '2026-10-08T21:00').text, 'Due in 3 days');
});

test('which deadlines count as soon has not moved', () => {
  const page = pageAt('2026-10-05T09:00:00-05:00', 'America/Chicago');
  assert.equal(due(page, '2026-10-06T23:59').level, 'urgent');
  assert.equal(due(page, '2026-10-08T23:59').level, 'soon');
  assert.equal(due(page, '2026-10-09T08:00').level, 'soon');
  assert.equal(due(page, '2026-10-09T23:59').level, 'later');
  assert.equal(due(page, '2026-10-04T23:59').level, 'overdue');
});

test('days are right when the clocks change', () => {
  // Clocks go back on November 1, 2026 in Chicago, so that day has 25 hours.
  let page = pageAt('2026-11-01T00:30:00-05:00', 'America/Chicago');
  assert.equal(due(page, '2026-11-01T23:59').text, 'Due today');
  assert.equal(due(page, '2026-11-02T23:59').text, 'Due tomorrow');
  assert.equal(due(page, '2026-11-03T23:59').text, 'Due in 2 days');
  assert.equal(page("untilText(new Date('2026-11-02T10:00').toISOString())"), 'Tomorrow');
  assert.equal(page("untilText(new Date('2026-11-03T10:00').toISOString())"), 'In 2 days');
  // And forward on March 14, 2027, which has 23.
  page = pageAt('2027-03-13T23:30:00-06:00', 'America/Chicago');
  assert.equal(due(page, '2027-03-14T23:59').text, 'Due tomorrow');
  assert.equal(due(page, '2027-03-15T23:59').text, 'Due in 2 days');
  assert.equal(page("untilText(new Date('2027-03-15T10:00').toISOString())"), 'In 2 days');
});

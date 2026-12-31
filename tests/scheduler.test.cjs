const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

// The browser loads these as classic scripts sharing one global scope.
// Give each test fresh state and skip only DOM lookup and rendering.
function loadScheduler() {
  const app = vm.createContext({ document: { getElementById: () => null } });
  for (const file of ['config.js', 'utils.js', 'models.js', 'scheduler.js', 'ui.js']) {
    const path = join(__dirname, '..', 'frontend', 'static', 'js', file);
    vm.runInContext(readFileSync(path, 'utf8'), app, { filename: file });
  }
  app.updateMainView = () => {};
  return { app, state: vm.runInContext('state', app) };
}

function meeting(day, start, end, term = 'Fall') {
  return { day, start, end, term };
}

function section(type, label, ...meetings) {
  return { type, label, meetings };
}

function course(code, ...sections) {
  return { code, sections, colorIndex: 0 };
}

function labels(schedules) {
  return Array.from(schedules, schedule =>
    Array.from(schedule.selections, selection => selection.label).join(' + '),
  );
}

test('a tutorial can start exactly when the lecture ends, but cannot overlap it', () => {
  const { app } = loadScheduler();
  const demo = course('DEMO101',
    section('Lecture', 'LEC01', meeting('Mon', '09:00', '10:00')),
    section('Tutorial', 'TUT01', meeting('Mon', '09:30', '10:30')),
    section('Tutorial', 'TUT02', meeting('Mon', '10:00', '11:00')),
  );
  const results = app.generateSchedulesForTerm('Fall', [demo]);
  assert.deepEqual(labels(results), ['LEC01 + TUT02']);
  assert.equal(results[0].compactness, 0);
  assert.equal(results[0].daysCount, 1);
  assert.equal(results[0].earliestStart, 9 * 60);
  assert.equal(results[0].latestEnd, 11 * 60);
});

test('a conflict with the second meeting of another course eliminates the whole section', () => {
  const { app } = loadScheduler();
  const first = course('DEMO101',
    section('Lecture', 'LEC01', meeting('Mon', '09:00', '10:00'), meeting('Wed', '09:00', '10:00')),
  );
  const second = course('DEMO202',
    section('Lab', 'LAB01', meeting('Wed', '09:59', '11:00')),
  );
  assert.equal(app.generateSchedulesForTerm('Fall', [first, second]).length, 0);
  second.sections.push(section('Lab', 'LAB02', meeting('Tue', '09:00', '10:00')));
  assert.deepEqual(labels(app.generateSchedulesForTerm('Fall', [first, second])), ['LEC01 + LAB02']);
});

test('the same time slot can be reused in another term without mixing meetings', () => {
  const { app, state } = loadScheduler();
  state.courses = [
    course('DEMO101', section('Lecture', 'LEC01',
      meeting('Mon', '09:00', '10:00'), meeting('Tue', '13:00', '14:00', 'Winter'),
    )),
    course('DEMO202', section('Lab', 'LAB01', meeting('Mon', '09:00', '10:00', 'Winter'))),
  ];
  app.generateAlgorithm();
  const fall = app.getSortedSchedulesForTerm('Fall');
  const winter = app.getSortedSchedulesForTerm('Winter');
  assert.deepEqual(labels(fall), ['LEC01']);
  assert.deepEqual(labels(winter), ['LEC01 + LAB01']);
  assert.equal(fall[0].latestEnd, 10 * 60);
  assert.equal(winter[0].daysCount, 2);
  assert.equal(winter[0].compactness, 0);
  assert.equal(app.getSortedSchedulesForTerm('Summer').length, 0);
  assert.equal(state.courses[0].sections[0].meetings.length, 2);
});

test('meeting validation rejects empty, incomplete, reversed and overlapping times', () => {
  const { app } = loadScheduler();
  const slot = meeting('Fri', '09:00', '10:00');
  for (const invalid of [
    [], [{ ...slot, term: 'Unknown' }], [{ ...slot, day: '' }],
    [{ ...slot, end: '09:00' }], [{ ...slot, end: '08:45' }],
    [slot, meeting('Fri', '09:15', '09:45')],
  ]) {
    assert.equal(app.validateMeetings(invalid), false, JSON.stringify(invalid));
  }
  assert.equal(app.validateMeetings([slot, meeting('Fri', '10:00', '11:00')]), true);
});

// A has a one-hour gap. B and D meet on two days. C is back-to-back on one day.
function alternatives() {
  return course('DEMO303',
    section('Lecture', 'B', meeting('Mon', '10:00', '11:00'), meeting('Tue', '10:00', '11:00')),
    section('Lecture', 'C', meeting('Mon', '12:00', '13:00'), meeting('Mon', '13:00', '14:00')),
    section('Lecture', 'A', meeting('Mon', '11:00', '12:00'), meeting('Mon', '09:00', '10:00')),
    section('Lecture', 'D', meeting('Mon', '09:00', '10:00'), meeting('Tue', '09:00', '10:00')),
  );
}

for (const [sortBy, expected] of Object.entries({
  'fewer-days': ['A', 'C', 'D', 'B'],
  'earliest-finish': ['D', 'B', 'A', 'C'],
  'latest-start': ['C', 'B', 'A', 'D'],
  compact: ['C', 'B', 'D', 'A'],
})) {
  test(`sorting by ${sortBy} preserves the original generation order`, () => {
    const { app, state } = loadScheduler();
    state.courses = [alternatives()];
    app.generateAlgorithm();
    state.sortBy = sortBy;
    app.sortSchedulesForTerm('Fall');
    assert.deepEqual(labels(app.getSortedSchedulesForTerm('Fall')), expected);
    const originals = app.getGeneratedSchedulesForTerm('Fall');
    assert.deepEqual(labels(originals), ['B', 'C', 'A', 'D']);
    assert.equal(originals[2].compactness, 60);
  });
}

test('page indexes stay in range, reset after sorting and remain independent by term', () => {
  const { app, state } = loadScheduler();
  state.courses = [alternatives()];
  app.generateAlgorithm();
  assert.equal(app.setCurrentIndexForTerm('Fall', -1), 0);
  assert.equal(app.setCurrentIndexForTerm('Fall', 99), 3);
  assert.equal(app.setCurrentIndexForTerm('Summer', 1), 0);
  assert.equal(app.getCurrentIndexForTerm('Fall'), 3);
  app.sortSchedulesForTerm('Fall');
  assert.equal(app.getCurrentIndexForTerm('Fall'), 0);
});

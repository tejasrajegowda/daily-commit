// Quick add (src/rules/quickAdd.ts): a title with a day and a time read out of one typed line, and
// nothing guessed silently. All data here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import { readSentence, type Sentence } from '../../src/rules/quickAdd.ts';
import { rowProblem } from '../../src/rules/timetable.ts';

const TODAY = '2026-01-06';                                              // a Tuesday
const THU = '2026-01-08', WED = '2026-01-07';
const say = (text: string, today = TODAY): Sentence => readSentence(text, today, 240);
/** What was read, without the notes: title, day, kind, start, end. */
const got = (text: string, today = TODAY) => { const s = say(text, today); return [s.title, s.date, s.kind, s.start, s.end]; };
const h = (hour: number, minute = 0) => hour * 60 + minute;

test('a day and a time', () => {
  const table: readonly (readonly [string, ...ReturnType<typeof got>])[] = [
    ['Office Thursday 11', 'Office', THU, 'moment', h(11), h(11)],
    ['Gym 7pm tomorrow', 'Gym', WED, 'moment', h(19), h(19)],
    ['Tomorrow at 9 call the bank', 'call the bank', WED, 'moment', h(9), h(9)],
    ['Dentist on Friday at 11:30', 'Dentist', '2026-01-09', 'moment', h(11, 30), h(11, 30)],
    ['Lunch today', 'Lunch', TODAY, undefined, undefined, undefined],
    ['Lunch 13:15', 'Lunch', undefined, 'moment', h(13, 15), h(13, 15)],
    ['Call at 16', 'Call', undefined, 'moment', h(16), h(16)],
    ['THURSDAY 4 PM standup', 'standup', THU, 'moment', h(16), h(16)],
    ['Noon walk 12pm', 'Noon walk', undefined, 'moment', h(12), h(12)],
    ['Office, Thursday, 11.', 'Office', THU, 'moment', h(11), h(11)],
    ['Office Thursday 11 with Sam', 'Office with Sam', THU, 'moment', h(11), h(11)],
    ['Office 11 Thursday', 'Office', THU, 'moment', h(11), h(11)],
    ['Office this Thursday 11', 'Office', THU, 'moment', h(11), h(11)],
    ['Office from 10 Thursday', 'Office', THU, 'moment', h(10), h(10)],
    ['Meet 4-6pm Sam', 'Meet Sam', undefined, 'stretch', h(16), h(18)],
    ['Just a title', 'Just a title', undefined, undefined, undefined, undefined],
    ['', '', undefined, undefined, undefined, undefined],
  ];
  for (const [text, ...want] of table) assert.deepEqual(got(text), want, text);
});

test('a weekday is the next one to come; on that very day it is today, and says so', () => {
  assert.equal(say('Office Thursday', '2026-01-09').date, '2026-01-15', 'past it: next week’s');
  assert.equal(say('Office Monday').date, '2026-01-12');
  const s = say('Office Tuesday 11');
  assert.equal(s.date, TODAY);
  assert.ok(s.unsure.some(u => u.includes('“Tuesday” is read as today')));
  assert.deepEqual(say('Office Wednesday 15:00').unsure, []);
});

test('a range is a stretch', () => {
  const table: readonly (readonly [string, number, number])[] = [
    ['Study 4-6', h(16), h(18)], ['Study 4 to 6', h(16), h(18)], ['Study from 4 until 6', h(16), h(18)], ['Study 16:00–18:00', h(16), h(18)],
    ['Study 4 - 6pm', h(16), h(18)], ['Study 4-6 pm', h(16), h(18)], ['Study 11-1', h(11), h(13)], ['Study 11-1pm', h(11), h(13)], ['Study 10am-1', h(10), h(13)],
    ['Study 9-11', h(9), h(11)], ['Study 10-12', h(10), h(12)], ['Study 7:30-8:15', h(7, 30), h(8, 15)], ['Study 8pm-10', h(20), h(22)], ['Study 16-18', h(16), h(18)],
    ['Study 7-9pm', h(19), h(21)], ['Study 5-11am', h(5), h(11)], ['Study 10pm-12', h(22), h(24)], ['Study 7-7', h(7), h(19)],
    ['Study 22:00-02:00', h(22), h(26)], ['Study 10pm-1am', h(22), h(25)],
  ];
  for (const [text, start, end] of table) assert.deepEqual(got(text), ['Study', undefined, 'stretch', start, end], text);
  assert.deepEqual(got('4-6 study on Thursday'), ['study', THU, 'stretch', h(16), h(18)]);
});

test('am or pm at the end of a range is meant for its start too, and the reading is said', () => {
  const table: readonly (readonly [string, number, number])[] = [
    ['Study 10:30-11pm', h(22, 30), h(23)], ['Study 10:30-11:30pm', h(22, 30), h(23, 30)], ['Study 10:15 to 11:45pm', h(22, 15), h(23, 45)], ['Study 10-11:30pm', h(22), h(23, 30)],
    ['Study 12-1am', h(24), h(25)], ['Study 11:30-12:30am', h(23, 30), h(24, 30)], ['Study 1-3am', h(25), h(27)], ['Study 9-12am', h(21), h(24)],
    ['Study 10:30-11am', h(10, 30), h(11)], ['Study 12-1pm', h(12), h(13)], ['Study 11:30-1pm', h(11, 30), h(13)], ['Study 9-12pm', h(9), h(12)],
  ];
  for (const [text, start, end] of table) {
    assert.deepEqual(got(text), ['Study', undefined, 'stretch', start, end], text);
    assert.ok(say(text).unsure.some(u => u.includes('is read as')), `${text}: ${say(text).unsure.join(' | ')}`);
  }
  assert.deepEqual(got('Study 09:30-10:30pm'), ['Study', undefined, 'stretch', h(9, 30), h(22, 30)], 'a leading zero is the 24-hour clock');
  assert.deepEqual(say('Study 10pm-11pm').unsure, [], 'nothing was carried over');
});

test('an evening range that ends after midnight is read, however the end is written', () => {
  for (const [text, start, end] of [['Shift 22:00-1:30', h(22), h(25, 30)], ['Shift 23:00-2:00', h(23), h(26)], ['Shift 21:00 to 1:00', h(21), h(25)], ['Shift 13:30-2:30', h(13, 30), h(14, 30)]] as const) {
    assert.deepEqual(got(text), ['Shift', undefined, 'stretch', start, end], text);
    assert.ok(say(text).unsure.some(u => u.includes('is read as')), text);
  }
  assert.equal(say('Shift 22:00-6:00').start, undefined, 'one that leaves its day still isn’t');
});

test('a time that only bounds is no start: it stays in the title and is named', () => {
  for (const [text, title, date, piece] of [
    ['Study until 18:00', 'Study until 18:00', undefined, '“until 18:00”'], ['Study till 6pm tomorrow', 'Study till 6pm', WED, '“till 6pm”'],
    ['Meeting before 18:00 tomorrow', 'Meeting before 18:00', WED, '“before 18:00”'], ['Meeting after 18:00', 'Meeting after 18:00', undefined, '“after 18:00”'],
    ['Report before Thursday 18:00', 'Report before Thursday 18:00', undefined, '“before Thursday 18:00”'],
  ] as const) {
    const s = say(text);
    assert.deepEqual([s.title, s.date, s.kind, s.start, s.end], [title, date, undefined, undefined, undefined], text);
    assert.ok(s.unsure.some(u => u.includes(piece)), `${text}: ${s.unsure.join(' | ')}`);
  }
  assert.deepEqual(got('Study 4 until 6'), ['Study', undefined, 'stretch', h(16), h(18)], 'between two times it makes a range');
  assert.deepEqual(got('Study after 18:00-19:00'), ['Study after', undefined, 'stretch', h(18), h(19)], 'a range has its own start');
  assert.deepEqual(got('Lunch 13:00 after the gym'), ['Lunch after the gym', undefined, 'moment', h(13), h(13)]);
  assert.deepEqual(got('Call Sam after lunch 14:00'), ['Call Sam after lunch', undefined, 'moment', h(14), h(14)]);
});

test('a bare hour is afternoon from 1 to 6 and morning from 7 to 11, and it says so', () => {
  for (const [hour, want, word] of [[1, 13, 'afternoon'], [6, 18, 'afternoon'], [7, 7, 'morning'], [11, 11, 'morning']] as const) {
    const s = say(`Call at ${hour}`);
    assert.equal(s.start, h(want));
    assert.equal(s.unsure.length, 1);
    assert.ok(s.unsure[0]!.includes(word) && s.unsure[0]!.includes(`“${hour}”`), `${hour}`);
  }
  assert.deepEqual([say('Call at 4:30').start, say('Call at 4:30').unsure.length], [h(16, 30), 1], 'the same with minutes');
  for (const sure of ['Call at 16', 'Call at 12', 'Call at 4pm', 'Call at 04:30', 'Call at 11:30', 'Call 9am', 'Study 16:00-18:00', 'Study 4pm-6pm']) assert.deepEqual(say(sure).unsure, [], sure);
  assert.deepEqual(say('Study 4-6').unsure, ['“4-6” is read as 16:00–18:00']);
  assert.deepEqual(say('Study 10am-1').unsure, ['“10am-1” is read as 10:00–13:00'], 'one open end is enough');
});

test('“by” a time is a deadline; when to be nudged is left open', () => {
  assert.deepEqual(got('Report by 18:00'), ['Report', undefined, 'by', undefined, h(18)]);
  assert.deepEqual(got('Report by Thursday 18:00'), ['Report', THU, 'by', undefined, h(18)]);
  assert.deepEqual(got('Report by 6pm on Thursday'), ['Report', THU, 'by', undefined, h(18)]);
  assert.deepEqual(got('Report Thursday by 18:00'), ['Report', THU, 'by', undefined, h(18)]);
  const noTime = say('Report by Thursday');
  assert.deepEqual([noTime.title, noTime.date, noTime.kind], ['Report by Thursday', undefined, undefined]);
  assert.ok(noTime.unsure[0]!.includes('“by Thursday” needs a time'));
  const range = say('Report by Thursday 4-6pm');
  assert.deepEqual([range.title, range.date, range.kind, range.start, range.end], ['Report by Thursday', undefined, 'stretch', h(16), h(18)], 'a range is no deadline');
  assert.ok(range.unsure[0]!.includes('“by Thursday” needs a time'));
  assert.deepEqual(got('Report by 4-6pm'), ['Report by', undefined, 'stretch', h(16), h(18)]);
  const people = say('Report by Thursday 6 people');
  assert.deepEqual([people.title, people.date, people.kind], ['Report by Thursday 6 people', undefined, undefined]);
  assert.ok(people.unsure.some(u => u.includes('“by Thursday” needs a time')));
  assert.deepEqual(got('Photo by Sam 16:00'), ['Photo by Sam', undefined, 'moment', h(16), h(16)]);
});

test('after midnight is the end of the day it is said for, and says so', () => {
  const s = say('Lights out 00:30');
  assert.deepEqual([s.title, s.start], ['Lights out', h(24, 30)]);
  assert.ok(s.unsure[0]!.includes('after midnight'));
  assert.equal(say('Up at 5am').start, h(5));
  assert.equal(readSentence('Up at 5am', TODAY, 360).start, h(29), 'the boundary is the owner’s');
  const long = say('Shift 22:00-06:00');
  assert.deepEqual([long.title, long.start], ['Shift 22:00-06:00', undefined], 'it would leave its day, so it isn’t read');
  assert.ok(long.unsure[0]!.includes('“22:00-06:00”'));
  assert.equal(say('Shift 22:00-11:00').title, 'Shift 22:00-11:00', 'eleven is not 23:00 beside a 22:00');
});

test('a number that isn’t surely a time stays in the title', () => {
  for (const text of ['Call 2026', 'Buy 3 apples tomorrow', 'Walk 30 min', 'Chapters 4-6 to revise', 'Flat 24', 'Win 25-30', 'Room 7a', 'Pay 4.50', 'Call 13pm', 'Call 0pm', 'Call 9:75', 'Call 24:00', '4 to 6 people for dinner', 'Gifts from 4 friends', 'Book by 3 authors']) {
    const s = say(text);
    assert.deepEqual([s.kind, s.start, s.end], [undefined, undefined, undefined], text);
    assert.equal(s.title, text.replace(' tomorrow', ''), text);
  }
  assert.deepEqual(say('Call 2026').unsure, []);
  for (const text of ['Buy 3 apples', 'Pay 4.50', 'Read the 3rd chapter tomorrow', 'Lunch today']) assert.deepEqual(say(text).unsure, [], text);
  assert.deepEqual(got('Thursday 11 people for dinner'), ['11 people for dinner', THU, undefined, undefined, undefined]);
  assert.deepEqual(got('Run tomorrow 5 km'), ['Run 5 km', WED, undefined, undefined, undefined]);
  assert.ok(say('Office 11').unsure[0]!.includes('“11” may be a time'), 'left alone, and said');
  assert.equal(say('Office 11').title, 'Office 11');
});

test('a second time or a second day is left in the title and named', () => {
  const s = say('Call 9am 5pm');
  assert.deepEqual([s.title, s.start], ['Call 5pm', h(9)]);
  assert.ok(s.unsure[0]!.includes('“5pm”'));
  const d = say('Move Thursday to Friday');
  assert.deepEqual([d.title, d.date], ['Move to Friday', THU]);
  assert.ok(d.unsure[0]!.includes('“Friday”'));
});

test('a day it can’t be sure of is left in the title and named', () => {
  const left = (text: string, piece: string) => {
    const s = say(text);
    assert.deepEqual([s.title, s.date], [text, undefined], text);
    assert.ok(s.unsure.some(u => u.includes(piece)), `${text}: ${s.unsure.join(' | ')}`);
  };
  left('Office next Thursday', '“next Thursday”');
  left('Office every Monday', '“every Monday”');
  left('Dentist 11 January', '“11 January”');
  left('Dentist Thursday 11 January', '“11 January”');
  left('Dentist January 11', '“January 11”');
  left('Dentist at 11 January', '“11 January”');
  left('Dentist Thursday 11th', '“11th”');
  left('Dentist Thursday 11/1', '“11/1”');
  left('Gym fri', '“fri”');
  assert.deepEqual(got('Dentist 11 January 4pm'), ['Dentist 11 January', undefined, 'moment', h(16), h(16)], 'a sure time is still read');
  assert.deepEqual(got('We may go'), ['We may go', undefined, undefined, undefined, undefined]);
});

test('words that move a day leave it unread, and say so; the time is still read', () => {
  for (const [text, title, start, piece] of [
    ['Call the day after tomorrow at 4pm', 'Call the day after tomorrow', h(16), 'day after tomorrow”'],
    ['Dentist Thursday next week at 3pm', 'Dentist Thursday next week', h(15), '“Thursday next week”'],
    ['Dentist next week Thursday 3pm', 'Dentist next week Thursday', h(15), 'next week Thursday”'],
    ['Dentist next week on Thursday 3pm', 'Dentist next week on Thursday', h(15), 'next week on Thursday”'],
    ['Dentist a week from tomorrow 3pm', 'Dentist a week from tomorrow', h(15), 'week from tomorrow”'],
    ['Dentist two days after Thursday 3pm', 'Dentist two days after Thursday', h(15), 'days after Thursday”'],
    ['Dentist in 2 weeks Thursday 3pm', 'Dentist in 2 weeks Thursday', h(15), 'weeks Thursday”'],
    ['Dentist Thursday in 2 weeks 3pm', 'Dentist Thursday in 2 weeks', h(15), '“Thursday in 2 weeks”'],
    ['Dentist Thursday 3pm next week', 'Dentist Thursday next week', h(15), '“Thursday 3pm next week”'],
    ['Dentist Thursday after next 3pm', 'Dentist Thursday after next', h(15), '“Thursday after next”'],
    ['Open until Friday', 'Open until Friday', undefined, '“until Friday”'],
  ] as const) {
    const s = say(text);
    assert.deepEqual([s.title, s.date, s.start], [title, undefined, start], text);
    assert.ok(s.unsure.some(u => u.includes(piece) && u.includes('pick the day')), `${text}: ${s.unsure.join(' | ')}`);
  }
  assert.deepEqual(got('Dentist Thursday this week 3pm'), ['Dentist this week', THU, 'moment', h(15), h(15)], 'this week is the day that is read');
  assert.deepEqual(got('Dentist this week Thursday 3pm'), ['Dentist this week', THU, 'moment', h(15), h(15)], 'on either side of it');
  assert.deepEqual(got('Sports day Thursday 3pm'), ['Sports day', THU, 'moment', h(15), h(15)], 'a day that is no measure moves nothing');
  assert.deepEqual(got('Call Sam a day early Thursday'), ['Call Sam a day early', THU, undefined, undefined, undefined]);
});

test('a short day name counts beside a time only', () => {
  assert.deepEqual(got('Gym fri 7pm'), ['Gym', '2026-01-09', 'moment', h(19), h(19)]);
  assert.deepEqual(got('Gym 7pm on Thurs'), ['Gym', THU, 'moment', h(19), h(19)]);
  assert.deepEqual(got('Gym fri 7'), ['Gym', '2026-01-09', 'moment', h(7), h(7)]);
  assert.deepEqual(got('We sat 3 exams'), ['We sat 3 exams', undefined, undefined, undefined, undefined]);
  assert.deepEqual([say('Buy sun cream').title, say('Buy sun cream').unsure], ['Buy sun cream', []]);
});

test('what is in quotes is title, whatever it says', () => {
  assert.deepEqual(got('"Thursday 11 by 18:00"'), ['Thursday 11 by 18:00', undefined, undefined, undefined, undefined]);
  assert.deepEqual(got('“Office tomorrow”'), ['Office tomorrow', undefined, undefined, undefined, undefined]);
  assert.deepEqual(say('"Thursday 11"').unsure, []);
  assert.deepEqual(got('Watch "Friday 13" tomorrow 8pm'), ['Watch "Friday 13"', WED, 'moment', h(20), h(20)]);
  assert.deepEqual(got('Watch "The Friday film" tomorrow 8pm'), ['Watch "The Friday film"', WED, 'moment', h(20), h(20)]);
  assert.deepEqual(got('6" pipe tomorrow'), ['6" pipe', WED, undefined, undefined, undefined], 'one mark quotes nothing');
});

test('what was read is given back as it was typed', () => {
  assert.deepEqual(say('Office on Thursday at 11').understood, ['on Thursday', 'at 11']);
  assert.deepEqual(say('Report by Thursday 18:00').understood, ['by Thursday 18:00']);
  assert.deepEqual(say('Study from 4 to 6').understood, ['from 4 to 6']);
  assert.deepEqual(say('Just a title').understood, []);
});

const words = (list: readonly string[]) => list.join(' ').split(/\s+/).map(w => w.replace(/^["“”]+|[,;.!?"“”]+$/g, '')).filter(Boolean).sort();
const piece = fc.constantFrom('Office', 'study', 'Thursday', 'fri', 'sat', 'today', 'tomorrow', 'next', 'every', 'by', 'at', 'on', 'from', 'to', 'until', 'after', 'week', 'weeks', 'day', 'this', '2', '10:30', '11pm', '1am', '-', '11', '4', '4-6', '16:00', '7pm', 'pm', '4:30', '22:00-02:00',
  '22:00-06:00', '2026', '11th', '11/1', 'January', 'may', '"', '"Friday', '4pm"', 'Office,', '11.', 'with', 'people', '00:30', '12am', '–');

test('no word is ever lost: each is in the title or in what was read, once', () => {
  fc.assert(fc.property(fc.array(piece, { maxLength: 9 }), list => {
    const text = list.join(' ');
    const s = say(text);
    assert.deepEqual(words([s.title, ...s.understood]), words([text]), text);
  }), { numRuns: 4000 });
});

test('whatever is typed: it never throws, and what it reads is a row the rules accept', () => {
  const check = (text: string) => {
    const s = say(text);
    if (s.kind === undefined) assert.deepEqual([s.start, s.end], [undefined, undefined]);
    else if (s.kind === 'by') assert.ok(s.start === undefined && s.end !== undefined && rowProblem({ kind: 'moment', start: s.end, end: s.end }, 240) === undefined);
    else assert.equal(rowProblem({ kind: s.kind, start: s.start!, end: s.end! }, 240), undefined, text);
    assert.ok(s.date === undefined || (s.date >= TODAY && s.date <= '2026-01-12'));
  };
  fc.assert(fc.property(fc.array(piece, { maxLength: 9 }), list => check(list.join(' '))), { numRuns: 4000 });
  fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 60 }), check), { numRuns: 1000 });
  fc.assert(fc.property(fc.stringMatching(/^[0-9apm:\-– ]{0,14}$/), check), { numRuns: 3000 });
});

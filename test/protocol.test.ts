import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSeason } from '../src/engine/season.ts';
import { buildWeek } from '../src/engine/week.ts';
import { defaultAvailability, defaultProfile } from '../src/engine/defaults.ts';
import { describeProtocol, normalizeProtocol } from '../src/engine/protocol.ts';
import { applyNotes, applyProtocol, applySettings, applyStrengthTemplate, applyThresholds, applyWeeklyAvailability } from '../src/engine/settings.ts';
import { emptyState, generate, snapshot, undo } from '../src/engine/plan.ts';
import { runTool } from '../src/coach.ts';
import { addDays, dow } from '../src/engine/dates.ts';
import type { Profile, Race, SeasonWeek } from '../src/engine/types.ts';

const TODAY = '2026-11-11';
const base = (): Profile => ({ ...defaultProfile(), ftp: 280, runPower: 340, runPaceSecPerKm: 235, cssSecPer100: 92, birthYear: 1990, comeback: { active: false, weeksOff: 0 }, currentWeeklyHours: 11, maxWeeklyHours: 16 });
const races: Race[] = [{ id: 'a', name: 'Main 70.3', date: '2027-06-27', type: 'half', priority: 'A' }];
const week = (p: Profile, phase: SeasonWeek['phase'], a = defaultAvailability()) => {
  const { weeks } = buildSeason({ today: TODAY, profile: p, availability: a, races, ctl: 70 });
  const w = weeks.find((x) => x.phase === phase && !x.recovery)!;
  return { w, sessions: buildWeek(w, p, a).sessions };
};
const codes = (r: { sessions: { workout: { code: string }; role: string }[] }) => r.sessions.map((s) => s.workout.code);
const hardKeys = (r: { sessions: { workout: { hard: boolean }; role: string }[] }) => r.sessions.filter((s) => s.role === 'key' && s.workout.hard).length;

test('protocol: validation and description', () => {
  assert.deepEqual(normalizeProtocol({ intensityModel: 'polarised', qualityPerWeek: '2', strengthPerWeek: 9, bogus: 1, taperWeeks: 'auto' }), { intensityModel: 'polarised', qualityPerWeek: 2 }, 'bad values are dropped, auto clears');
  assert.equal(normalizeProtocol({}), undefined);
  assert.match(describeProtocol({ intensityModel: 'polarised', strengthPerWeek: 1, taperWeeks: 2 }), /polarised intensity, 1 strength session\/week, 2-week taper/);
  assert.match(describeProtocol(undefined), /^defaults/);
});

test('polarised intensity: no sweet spot, threshold or tempo; one VO2 session per sport; race work and the return block untouched', () => {
  const pyramidal = week(base(), 'build');
  assert.ok(codes(pyramidal).some((c) => /bike\.(threshold|overunder)|run\.threshold|swim\.css/.test(c)), 'the default build week has threshold work');
  const pol = { ...base(), protocol: { intensityModel: 'polarised' as const } };
  for (const phase of ['base', 'build'] as const) {
    const r = week(pol, phase);
    const c = codes(r);
    assert.ok(!c.some((x) => /^(bike\.sweetspot|bike\.threshold|bike\.overunder|run\.tempo|run\.threshold|swim\.css)/.test(x)), `${phase}: ${c.join(' ')}`);
    assert.ok(c.some((x) => x.startsWith('bike.vo2')), `${phase}: VO2 present`);
    for (const sport of ['bike', 'run', 'swim']) assert.ok(r.sessions.filter((s) => s.sport === sport && s.role === 'key' && s.workout.hard && /vo2|speed/.test(s.workout.code)).length <= 1, `${phase} ${sport}: at most one VO2-type`);
  }
  const specific = codes(week(pol, 'specific'));
  assert.ok(specific.some((c) => c === 'bike.racepace' || c === 'bike.course'), 'race-specific work stays in the specific block');
  const rebuild = week({ ...pol, comeback: { active: true, weeksOff: 8 } }, 'rebuild');
  assert.ok(!codes(rebuild).some((x) => x.startsWith('bike.vo2')), 'the return-to-training block keeps its own gentler intensity');
});

test('quality cap, strength frequency and block, swims, long-session caps and taper all change the plan', () => {
  const capped = week({ ...base(), protocol: { qualityPerWeek: 1 } }, 'build');
  assert.ok(hardKeys(week(base(), 'build')) >= 2);
  assert.equal(hardKeys(capped), 1);
  assert.ok(capped.sessions.some((s) => s.sport === 'run' && s.role === 'easy'), 'capped sessions become easy ones, not holes');

  const count = (r: ReturnType<typeof week>, sport: string) => r.sessions.filter((s) => s.sport === sport).length;
  assert.equal(count(week({ ...base(), protocol: { strengthPerWeek: 0 } }, 'build'), 'strength'), 0);
  assert.equal(count(week({ ...base(), protocol: { strengthPerWeek: 3 } }, 'build'), 'strength'), 3);
  assert.equal(count(week({ ...base(), protocol: { strengthPerWeek: 3 } }, 'specific'), 'strength'), 2, 'lighter in the specific block');
  assert.equal(count(week({ ...base(), protocol: { strengthPerWeek: 3 } }, 'race'), 'strength'), 0, 'none in race week');
  const forced = week({ ...base(), protocol: { strengthBlock: 'power' } }, 'build').sessions.find((s) => s.sport === 'strength')!;
  assert.match(forced.workout.name, /Power/);
  assert.equal(count(week({ ...base(), protocol: { swimsPerWeek: 5 } }, 'build'), 'swim'), 5);
  assert.equal(count(week({ ...base(), protocol: { swimsPerWeek: 1 } }, 'build'), 'swim'), 1);

  const longRide = (p: Profile) => Math.max(...week(p, 'specific').sessions.filter((s) => s.sport === 'bike' && s.role === 'long').map((s) => s.workout.durationMin));
  const uncapped = longRide(base());
  assert.ok(uncapped > 120, `default long ride ${uncapped}`);
  assert.ok(longRide({ ...base(), protocol: { longRideMaxMin: 120 } }) <= 120);
  const taper = (p: Profile) => buildSeason({ today: TODAY, profile: p, availability: defaultAvailability(), races, ctl: 70 }).weeks.filter((w) => w.phase === 'taper').length;
  assert.equal(taper(base()), 1);
  assert.equal(taper({ ...base(), protocol: { taperWeeks: 3 } }), 3);
  assert.equal(taper({ ...base(), protocol: { taperWeeks: 0 } }), 0);
});

test('custom strength sessions replace the built-in exercises, and can be reset', () => {
  const s = emptyState();
  s.profile = base();
  const ex = [{ name: 'Trap-bar deadlift', sets: '5 × 3', load: '90% 1RM' }, { name: 'Single-leg calf raise', sets: '4 × 6 each', load: 'heavy, 3 s lowering', note: 'Achilles' }, { name: 'Pull-up', sets: '4 × 5', load: 'bodyweight + 10 kg' }];
  assert.deepEqual(applyStrengthTemplate(s, { variant: 'A', exercises: ex }).length, 1);
  generate(s, '2027-01-04');
  const sessions = s.sessions.filter((x) => x.sport === 'strength');
  assert.ok(sessions.length >= 2);
  const a = sessions.find((x) => x.workout.exercises?.[0].name === 'Trap-bar deadlift')!;
  assert.equal(a.workout.exercises!.length, 3);
  assert.match(a.workout.description, /customised/);
  assert.ok(sessions.some((x) => x.workout.exercises?.[0].name !== 'Trap-bar deadlift'), 'variant B is still the built-in one');
  assert.throws(() => applyStrengthTemplate(s, { variant: 'B', exercises: [{ name: 'x', sets: '1', load: '1' }] }), /3 to 12/);
  assert.throws(() => applyStrengthTemplate(s, { variant: 'B', exercises: [{ name: 'a', sets: '1', load: '1' }, { name: 'b', sets: '', load: '1' }, { name: 'c', sets: '1', load: '1' }] }), /Exercise 2/);
  assert.deepEqual(applyStrengthTemplate(s, { variant: 'A', reset: true }), ['Strength A: back to the built-in programme.']);
  assert.equal(s.profile.strengthTemplate, undefined);
});

test('settings tools: validation, old → new reporting, and nothing-changed', () => {
  const s = emptyState();
  s.profile = base();
  assert.deepEqual(applySettings(s, { progression: 'aggressive', max_weekly_hours: 14 }), ['Progression rate: moderate → aggressive.', 'Maximum weekly hours: 16 → 14.']);
  assert.deepEqual(applySettings(s, { progression: 'aggressive' }), []);
  assert.throws(() => applySettings(s, { progression: 'learned' }), /No rate has been learned/);
  assert.throws(() => applySettings(s, { max_weekly_hours: 80 }), /between 3 and 35/);
  assert.throws(() => applySettings(s, { limiter: 'cycling' }), /one of: none, swim, bike, run/);
  assert.throws(() => applySettings(s, { resumed_on: 'last week' }), /YYYY-MM-DD/);
  const cb = applySettings(s, { weeks_off: 6, resumed_on: '2026-10-26' });
  assert.match(cb[0], /Return to training: 0 weeks off → 6 weeks off, resumed 2026-10-26/);
  assert.deepEqual(applyThresholds(s, { ftp: 290, run_pace_sec_per_km: 230 }, TODAY), ['Bike FTP: 280 W → 290 W.', 'Run threshold pace: 3:55/km → 3:50/km.']);
  assert.equal(s.thresholdLog!.at(-1)!.ftp, 290);
  assert.throws(() => applyThresholds(s, { ftp: 29 }, TODAY), /between 80 and 600/);
  assert.deepEqual(applyNotes(s, { notes: ' no running on consecutive days ' }), ['Updated the standing notes the coach keeps.']);
  assert.equal(s.profile.coachNotes, 'no running on consecutive days');
  assert.deepEqual(applyNotes(s, { notes: '' }), ['Cleared the standing notes.']);
});

test('weekly availability and fixed days via the tool: partial updates, contradictions refused', () => {
  const s = emptyState();
  const r = applyWeeklyAvailability(s, { days: [{ day: 'Tue', minutes: 45 }, { day: 'Sat', no_limit: true }, { day: 'Thu', pool: false }], fixed: { swim: ['Mon', 'Wed', 'Fri'], long_run: 'Sat', rest: 'Thu' } });
  assert.match(r[0], /Tue 45 min/);
  assert.match(r[1], /swims Mon\/Wed\/Fri.*long run Sat.*rest Thu/);
  assert.deepEqual(s.availability.fixed, { swim: [0, 2, 4], longRun: 5, rest: 3 });
  assert.equal(s.availability.days[1].minutes, 45);
  assert.equal(s.availability.days[3].pool, false);
  assert.deepEqual(applyWeeklyAvailability(s, { days: [{ day: 'Tue', minutes: 45 }] }), [], 'no change reported when nothing changed');
  assert.throws(() => applyWeeklyAvailability(s, { fixed: { swim: ['Thu'] } }), /rest day and a swim day/);
  assert.throws(() => applyWeeklyAvailability(s, { fixed: { long_ride: 'Sat' } }), /cannot both be on Sat/);
  assert.throws(() => applyWeeklyAvailability(s, { days: [{ day: 'Mon', minutes: 0 }] }), /unavailable but also holds a fixed session/);
  assert.throws(() => applyWeeklyAvailability(s, { days: [{ day: 'Mon', minutes: 30, no_limit: true }] }), /either minutes or no_limit/);
  assert.throws(() => applyWeeklyAvailability(s, { days: [{ day: 'Funday', minutes: 30 }] }), /one of Mon, Tue/);
  assert.equal(s.availability.fixed!.swim!.length, 3, 'a refused change leaves the state as it was');
  applyWeeklyAvailability(s, { clear_fixed: ['swim', 'rest'] });
  assert.deepEqual(s.availability.fixed, { longRun: 5 });
  // the planner honours the new pattern
  const p = emptyState();
  p.profile = base();
  applyWeeklyAvailability(p, { fixed: { swim: ['Mon', 'Wed', 'Fri'], long_ride: 'Sun', long_run: 'Sat' } });
  generate(p, '2027-01-04');
  const swimDays = [...new Set(p.sessions.filter((x) => x.sport === 'swim' && x.date < '2027-01-11').map((x) => dow(x.date)))].sort();
  assert.deepEqual(swimDays, [0, 2, 4]);
  assert.equal(dow(p.sessions.find((x) => x.role === 'long' && x.sport === 'bike')!.date), 6);
});

test('coach tools: change settings, re-plan the following weeks, report it, and undo restores everything', () => {
  const s = emptyState();
  s.profile = base();
  generate(s, '2027-01-04');
  const before = JSON.stringify([s.profile, s.availability, s.sessions]);
  snapshot(s, 'Changes made by the coach');
  const changes: string[] = [];
  const out = runTool(s, '2027-01-04', 'set_protocol', { intensity_model: 'polarised', strength_per_week: 3, taper_weeks: 2 }, changes);
  assert.match(out, /Plan rules: defaults .* → polarised intensity, 3 strength sessions\/week, 2-week taper/);
  assert.match(out, /call replan with scope "week"/);
  assert.equal(changes.length, 2);
  runTool(s, '2027-01-04', 'set_weekly_availability', { fixed: { swim: ['Tue', 'Thu'] } }, changes);
  runTool(s, '2027-01-04', 'update_settings', { progression: 'conservative' }, changes);
  runTool(s, '2027-01-04', 'set_notes', { notes: 'avoid back-to-back hard days' }, changes);
  const th = runTool(s, '2027-01-04', 'set_thresholds', { ftp: 295 }, changes);
  assert.match(th, /may overwrite these/, 'warns that an Intervals.icu sync can overwrite thresholds');
  assert.equal(s.profile.ftp, 295);
  assert.equal(s.profile.protocol!.intensityModel, 'polarised');
  assert.deepEqual(s.availability.fixed, { swim: [1, 3] });
  assert.equal(s.profile.ramp, 'conservative');
  // a bad request comes back as an error the model can read, and changes nothing
  assert.throws(() => runTool(s, '2027-01-04', 'set_protocol', { strength_per_week: 7 }, changes), /whole number from 0 to 3/);
  assert.equal(runTool(s, '2027-01-04', 'set_protocol', { intensity_model: 'polarised' }, changes), 'Nothing changed — those values were already set.');
  // strength session of one day
  const lift = s.sessions.find((x) => x.sport === 'strength' && x.date > '2027-01-04')!;
  const ex = [{ name: 'Squat', sets: '4 × 4', load: '85% 1RM' }, { name: 'RDL', sets: '3 × 6', load: '80% 1RM' }, { name: 'Calf raise', sets: '3 × 8', load: 'heavy' }];
  runTool(s, '2027-01-04', 'set_strength_session', { id: lift.id, exercises: ex, reason: 'knee-friendly' }, changes);
  assert.equal(lift.locked, true);
  assert.equal(lift.workout.exercises![0].name, 'Squat');
  assert.throws(() => runTool(s, '2027-01-04', 'set_strength_session', { id: s.sessions.find((x) => x.sport === 'bike')!.id, exercises: ex }, changes), /not a strength session/);

  // undo: the settings, availability and sessions all come back, and the caller is told to re-plan
  const r = undo(s)!;
  assert.equal(r.label, 'Changes made by the coach');
  assert.equal(r.replan, true);
  generate(s, '2027-01-04', 'future');
  assert.equal(s.profile.protocol, undefined);
  assert.equal(s.profile.ftp, 280);
  assert.equal(s.profile.coachNotes, undefined);
  assert.deepEqual(s.availability.fixed, {});
  assert.equal(JSON.stringify([s.profile, s.availability]), JSON.stringify(JSON.parse(before).slice(0, 2)), 'settings and availability are exactly as before');
  assert.ok(!s.sessions.some((x) => x.workout.exercises?.[0]?.name === 'Squat'));
});

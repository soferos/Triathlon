import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyState, generate, reconcile, snapshot, undo, unlinkSession, viewState, type State } from '../src/engine/plan.ts';
import { proposeAdaptations, applyAdaptations } from '../src/engine/adapt.ts';
import { feedbackContext, recentFeedback, resolveFor, saveFeedback, strainSignal, unratedRecent, validateFeedback } from '../src/engine/feedback.ts';
import { assessReadiness } from '../src/engine/readiness.ts';
import { runTool } from '../src/coach.ts';
import type { Activity } from '../src/engine/types.ts';

const MON = '2027-01-04';
function fresh(): State {
  const s = emptyState();
  s.profile = { ...s.profile, ftp: 280, runPower: 340, cssSecPer100: 92, birthYear: 1990, currentWeeklyHours: 10, comeback: { active: false, weeksOff: 0 } };
  generate(s, MON);
  return s;
}
const act = (id: string, date: string, sport: Activity['sport'], durationMin: number, tss: number, x: Partial<Activity> = {}): Activity => ({ id, date, sport, name: id, durationMin, tss, ...x });

test('validation rejects out-of-range values and unknown tags', () => {
  assert.throws(() => validateFeedback({ rpe: 11 }), /RPE/);
  assert.throws(() => validateFeedback({ feel: 0 }), /Feel/);
  assert.throws(() => validateFeedback({ tags: ['grumpy'] }), /Unknown tag/);
  assert.deepEqual(validateFeedback({ rpe: 6, feel: 3, tags: ['heat', 'heat'], note: '  hot  ' }), { rpe: 6, feel: 3, tags: ['heat'], note: 'hot' });
});

test('feedback follows the activity through unlink and link; empty input clears it', () => {
  const s = fresh();
  const x = s.sessions.find((q) => q.sport === 'run' && q.date >= MON)!;
  s.activities.push(act('r1', x.date, 'run', x.workout.durationMin, x.workout.tss));
  reconcile(s);
  assert.equal(s.sessions.find((q) => q.id === x.id)!.actual?.activityId, 'r1');
  saveFeedback(s, x.id, { rpe: 8, note: 'heavy' });
  assert.ok(s.feedback!['a:r1']);
  unlinkSession(s, x.id);
  assert.equal(resolveFor(s, s.activities[0])!.rpe, 8, 'kept with the activity');
  assert.ok(!s.feedback!['s:' + x.id]);
  saveFeedback(s, 'r1', {});
  assert.equal(s.feedback!['a:r1'], undefined);
});

test('planned sessions without an activity are keyed by session; imported RPE is used unless overridden', () => {
  const s = fresh();
  const x = s.sessions[0];
  assert.equal(saveFeedback(s, x.id, { feel: 2 }).key, `s:${x.id}`);
  s.activities.push(act('b1', MON, 'bike', 60, 50, { rpe: 6 }));
  assert.equal(resolveFor(s, s.activities[0])!.source, 'intervals');
  saveFeedback(s, 'b1', { rpe: 4 });
  assert.deepEqual([resolveFor(s, s.activities[0])!.rpe, resolveFor(s, s.activities[0])!.source], [4, 'you']);
  assert.throws(() => saveFeedback(s, 'nope', { rpe: 3 }), /not found/);
});

test('undo restores feedback', () => {
  const s = fresh();
  s.activities.push(act('b1', MON, 'bike', 60, 50));
  snapshot(s, 'x');
  saveFeedback(s, 'b1', { rpe: 5 });
  undo(s);
  assert.equal(s.feedback?.['a:b1'], undefined);
});

test('context lists recent feedback and unrated sessions', () => {
  const s = fresh();
  const today = '2027-01-06';
  s.activities.push(act('b1', '2027-01-05', 'bike', 60, 50), act('b2', '2027-01-06', 'run', 40, 40));
  saveFeedback(s, 'b1', { rpe: 7, tags: ['heat'] });
  const c = feedbackContext(s, today);
  assert.match(c, /RPE 7\/10/);
  assert.match(c, /Not yet rated: .*b2/);
  assert.deepEqual(unratedRecent(s, today).map((u) => u.id), ['b2']);
  assert.equal(recentFeedback(s, today).length, 1);
});

test('two rough sessions in four days lower readiness; one does not', () => {
  const s = fresh();
  const today = '2027-01-06';
  s.activities.push(act('a', '2027-01-04', 'run', 40, 40), act('b', '2027-01-05', 'bike', 60, 50), act('c', '2027-01-06', 'run', 30, 30));
  saveFeedback(s, 'a', { feel: 2 });
  assert.equal(strainSignal(s, today), null);
  saveFeedback(s, 'b', { rpe: 8 });
  const sig = strainSignal(s, today)!;
  assert.equal(sig.status, 'warn');
  const base = assessReadiness(today, [], { fatigue: 2, soreness: 2, stress: 2 } as any);
  const withStrain = assessReadiness(today, [], { fatigue: 2, soreness: 2, stress: 2 } as any, undefined, sig);
  assert.ok(withStrain.score! < base.score!);
  assert.ok(withStrain.signals.some((x) => x.key === 'sessions'));
  assert.ok(viewState(s, today).readiness.signals.some((x) => x.key === 'sessions'));
});

test('an easy session that felt hard moves the next hard session', () => {
  const s = fresh();
  const hard = s.sessions.find((x) => x.workout.hard && x.sport !== 'strength' && x.date > MON && x.date <= '2027-01-09' && !x.locked)!;
  const prev = addDay(hard.date, -1);
  s.activities.push(act('easy1', prev, 'bike', 60, 40, { intensity: 0.65 }));
  saveFeedback(s, 'easy1', { rpe: 8, tags: ['legs heavy'] });
  const p = proposeAdaptations(s, prev).filter((a) => a.kind === 'felt');
  assert.equal(p.length, 1, JSON.stringify(proposeAdaptations(s, prev).map((a) => a.title)));
  assert.match(p[0].detail, /RPE 8/);
  const changes = applyAdaptations(s, prev);
  assert.ok(changes.length >= 1);
  assert.equal(proposeAdaptations(s, prev).filter((a) => a.kind === 'felt').length, 0);
});
const addDay = (d: string, n: number) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);

test('RPE 5 on an easy session proposes nothing; pain is flagged as advice', () => {
  const s = fresh();
  s.activities.push(act('e', '2027-01-05', 'run', 40, 30, { intensity: 0.65 }));
  saveFeedback(s, 'e', { rpe: 5 });
  assert.equal(proposeAdaptations(s, '2027-01-05').filter((a) => a.kind === 'felt').length, 0);
  saveFeedback(s, 'e', { rpe: 5, tags: ['pain'] });
  const [p] = proposeAdaptations(s, '2027-01-05').filter((a) => a.kind === 'felt');
  assert.match(p.title, /pain/);
  assert.equal(p.ops.length, 0);
});

test('the coach tool records and clears feedback', () => {
  const s = fresh();
  const x = s.sessions[0];
  const changes: string[] = [];
  runTool(s, MON, 'log_session_feedback', { id: x.id, rpe: 6, tags: ['heat'], note: 'hot' }, changes);
  assert.equal(s.feedback![`s:${x.id}`].rpe, 6);
  assert.match(changes[0], /Recorded feedback/);
  assert.throws(() => runTool(s, MON, 'log_session_feedback', { id: x.id, rpe: 12 }, changes), /RPE/);
  runTool(s, MON, 'log_session_feedback', { id: x.id, clear: true }, changes);
  assert.equal(s.feedback![`s:${x.id}`], undefined);
});

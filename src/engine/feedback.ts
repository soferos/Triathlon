// Per-session feedback: how a workout felt (RPE 1-10), an overall feel (1-5), tags and a note.
// Keyed by the activity when there is one (so it follows an unlink/link and covers unplanned
// extras), otherwise by the planned session. RPE recorded in Intervals.icu is used when the athlete
// has not said otherwise. The plan reacts to it (readiness, adaptation) and the coach reads it.
import type { Activity, Feedback, Session } from './types.ts';
import type { State } from './plan.ts';
import { addDays, diffDays } from './dates.ts';

export const FEEL_LABELS = ['Awful', 'Poor', 'OK', 'Good', 'Great'] as const;
export const FEEDBACK_TAGS = ['legs heavy', 'felt great', 'too hard', 'too easy', 'cut short', 'heat', 'poor sleep', 'fuelling', 'illness', 'pain', 'stress'] as const;

export interface FeedbackInput { rpe?: number | null; feel?: number | null; tags?: unknown; note?: unknown }

/** Clean up user input; throws a readable message for anything out of range. */
export function validateFeedback(i: FeedbackInput): Pick<Feedback, 'rpe' | 'feel' | 'tags' | 'note'> {
  const out: Pick<Feedback, 'rpe' | 'feel' | 'tags' | 'note'> = {};
  if (i.rpe != null) {
    const n = Number(i.rpe);
    if (!Number.isInteger(n) || n < 1 || n > 10) throw new Error('RPE must be a whole number from 1 (very easy) to 10 (maximal).');
    out.rpe = n;
  }
  if (i.feel != null) {
    const n = Number(i.feel);
    if (!Number.isInteger(n) || n < 1 || n > 5) throw new Error('Feel must be a whole number from 1 (awful) to 5 (great).');
    out.feel = n;
  }
  if (i.tags != null) {
    if (!Array.isArray(i.tags)) throw new Error('Tags must be a list.');
    const bad = i.tags.filter((t) => !(FEEDBACK_TAGS as readonly string[]).includes(String(t)));
    if (bad.length) throw new Error(`Unknown tag: ${bad.join(', ')}. Allowed: ${FEEDBACK_TAGS.join(', ')}.`);
    const tags = [...new Set(i.tags.map(String))];
    if (tags.length) out.tags = tags;
  }
  if (typeof i.note === 'string' && i.note.trim()) out.note = i.note.trim().slice(0, 600);
  return out;
}

/** The key a session's or activity's feedback is stored under. */
export function feedbackKey(s: State, id: string): { key: string; session?: Session; activity?: Activity } {
  const x = s.sessions.find((q) => q.id === id);
  const aid = x?.actual?.activityId ?? (x ? undefined : id);
  const a = aid ? s.activities.find((q) => q.id === aid) : undefined;
  if (a) return { key: `a:${a.id}`, session: x ?? s.sessions.find((q) => q.actual?.activityId === a.id), activity: a };
  if (x) return { key: `s:${x.id}`, session: x };
  throw new Error('Session or activity not found.');
}

export interface Resolved extends Feedback { source: 'you' | 'intervals' }

/** What is known about an activity's feedback: the athlete's own entry, else Intervals.icu's RPE. */
export function resolveFor(s: State, a: Activity): Resolved | undefined {
  const own = s.feedback?.[`a:${a.id}`];
  if (own) return { ...own, source: 'you' };
  if (a.rpe) return { rpe: a.rpe, at: '', date: a.date, name: a.name, sport: a.sport, source: 'intervals' };
  return undefined;
}
export function resolveForSession(s: State, x: Session): Resolved | undefined {
  if (x.actual?.activityId) {
    const a = s.activities.find((q) => q.id === x.actual!.activityId);
    return a ? resolveFor(s, a) : s.feedback?.[`a:${x.actual.activityId}`] ? { ...s.feedback[`a:${x.actual.activityId}`], source: 'you' } : undefined;
  }
  const own = s.feedback?.[`s:${x.id}`];
  return own ? { ...own, source: 'you' } : undefined;
}

/** Save (or, when everything is empty, remove) feedback. Returns what is stored now. */
export function saveFeedback(s: State, id: string, input: FeedbackInput, now = new Date().toISOString()): { key: string; feedback: Feedback | null } {
  const { key, session, activity } = feedbackKey(s, id);
  const v = validateFeedback(input);
  if (!v.rpe && !v.feel && !v.tags && !v.note) {
    if (s.feedback) delete s.feedback[key];
    return { key, feedback: null };
  }
  const date = activity?.date ?? session!.date;
  const fb: Feedback = {
    ...v, at: now, date,
    name: activity?.name ?? session!.workout.name,
    sport: (activity?.sport ?? session!.sport) as Feedback['sport'],
    planned: session ? (session.workout.hard ? 'hard' : 'easy') : undefined,
  };
  (s.feedback ??= {})[key] = fb;
  return { key, feedback: fb };
}

/** Every piece of feedback in the window, newest first, athlete entries plus imported RPE. */
export function recentFeedback(s: State, today: string, days = 14): (Resolved & { key: string })[] {
  const from = addDays(today, -days);
  const out = new Map<string, Resolved & { key: string }>();
  for (const [key, f] of Object.entries(s.feedback ?? {})) if (f.date >= from && f.date <= today) out.set(key, { ...f, key, source: 'you' });
  for (const a of s.activities) {
    if (a.date < from || a.date > today || out.has(`a:${a.id}`)) continue;
    const r = resolveFor(s, a);
    if (r) out.set(`a:${a.id}`, { ...r, key: `a:${a.id}`, planned: plannedHardness(s, a) });
  }
  return [...out.values()].sort((p, q) => q.date.localeCompare(p.date));
}
function plannedHardness(s: State, a: Activity): 'hard' | 'easy' | undefined {
  const x = s.sessions.find((q) => q.actual?.activityId === a.id);
  return x ? (x.workout.hard ? 'hard' : 'easy') : undefined;
}

/** Done sessions and unplanned activities in the last few days with nothing recorded about them. */
export function unratedRecent(s: State, today: string, days = 3, max = 3): { id: string; name: string; date: string; sport: string }[] {
  const from = addDays(today, -days);
  const out: { id: string; name: string; date: string; sport: string }[] = [];
  for (const a of [...s.activities].filter((q) => q.date >= from && q.date <= today && q.sport !== 'other' && q.durationMin >= 15).sort((p, q) => q.date.localeCompare(p.date))) {
    if (resolveFor(s, a)) continue;
    const x = s.sessions.find((q) => q.actual?.activityId === a.id);
    out.push({ id: x?.id ?? a.id, name: a.name, date: a.date, sport: a.sport });
    if (out.length >= max) break;
  }
  return out;
}

export const describeFeedback = (f: Resolved): string => {
  const bits = [f.rpe ? `RPE ${f.rpe}/10` : '', f.feel ? `feel ${FEEL_LABELS[f.feel - 1]}` : '', f.tags?.length ? f.tags.join(', ') : '', f.note ? `“${f.note}”` : ''].filter(Boolean);
  return bits.join(' · ');
};

/** One line per session for the coach. */
export function feedbackContext(s: State, today: string): string {
  const rows = recentFeedback(s, today, 14);
  const lines = rows.map((f) => `- ${f.date} ${f.name ?? ''} (${f.sport ?? '?'}${f.planned ? `, planned ${f.planned}` : ''}): ${describeFeedback(f)}${f.source === 'intervals' ? ' [from Intervals.icu]' : ''}`);
  const un = unratedRecent(s, today);
  const tail = un.length ? `\nNot yet rated: ${un.map((u) => `${u.date} ${u.name}`).join('; ')}.` : '';
  return lines.length ? lines.join('\n') + tail : `(none recorded)${tail}`;
}

/** Hard on the body for how it was meant to be: awful feel, or an easy session at RPE 7+. */
const rough = (f: Feedback) => (f.feel != null && f.feel <= 2) || (f.rpe != null && f.rpe >= 7 && f.planned !== 'hard') || !!f.tags?.some((t) => t === 'legs heavy' || t === 'illness');

/** A readiness signal from how recent sessions felt: two rough ones in four days is a pattern. */
export function strainSignal(s: State, today: string): { penalty: number; status: 'warn' | 'bad'; value: string; detail: string } | null {
  const rows = recentFeedback(s, today, 4).filter((f) => diffDays(today, f.date) <= 4 && rough(f));
  if (rows.length < 2) return null;
  const bad = rows.length >= 3;
  return {
    penalty: bad ? 20 : 12, status: bad ? 'bad' : 'warn', value: `${rows.length} rough sessions`,
    detail: `${rows.length} of your last sessions felt worse than they should (${rows.map((f) => `${f.name ?? f.date}: ${describeFeedback(f)}`).join('; ')}). One is noise; a run of them is the clearest sign of accumulating fatigue.`,
  };
}

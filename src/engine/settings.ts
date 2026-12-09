// Changes to how the plan is built, applied to the state with validation: used by the coach's tools.
// Every function throws an Error with a message fit to show the athlete, and returns the list of
// changes it made (empty when everything was already as asked).
import { checkKnob, describeProtocol, PROTOCOL_KEYS } from './protocol.ts';
import { recordThresholds, type State } from './plan.ts';
import { DAY_NAMES } from './dates.ts';
import type { Exercise, FixedDays, Protocol } from './types.ts';

const DAY: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
const dayIdx = (v: unknown): number => {
  const i = DAY[String(v)];
  if (i == null) throw new Error(`A day must be one of Mon, Tue, Wed, Thu, Fri, Sat, Sun (got "${v}").`);
  return i;
};
const oneOf = <T extends string>(what: string, v: unknown, allowed: readonly T[]): T => {
  if (!allowed.includes(v as T)) throw new Error(`${what} must be one of: ${allowed.join(', ')}.`);
  return v as T;
};
const range = (what: string, v: unknown, lo: number, hi: number, whole = false): number => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi || (whole && !Number.isInteger(n))) throw new Error(`${what} must be ${whole ? 'a whole number ' : ''}between ${lo} and ${hi}.`);
  return n;
};
const mmss = (secs: number) => `${Math.floor(secs / 60)}:${String(Math.round(secs % 60)).padStart(2, '0')}`;

/** Training settings from the Profile page. Thresholds and the return-to-training start are separate. */
export function applySettings(s: State, input: Record<string, unknown>): string[] {
  const p = s.profile, out: string[] = [];
  const set = <K extends keyof typeof p>(key: K, label: string, value: (typeof p)[K], show: (v: (typeof p)[K]) => string = String) => {
    if (JSON.stringify(p[key]) === JSON.stringify(value)) return;
    out.push(`${label}: ${p[key] == null ? 'not set' : show(p[key])} → ${show(value)}.`);
    p[key] = value;
  };
  if ('progression' in input) {
    const v = oneOf('Progression rate', input.progression, ['conservative', 'moderate', 'aggressive', 'learned'] as const);
    if (v === 'learned' && !p.learnedRamp) throw new Error('No rate has been learned from the athlete’s history yet: it needs about six months of fitness history with several build blocks.');
    set('ramp', 'Progression rate', v);
  }
  if ('recovery_cycle' in input) set('recoveryCycle', 'Recovery cycle', oneOf('Recovery cycle', input.recovery_cycle, ['auto', '3:1', '2:1'] as const));
  if ('limiter' in input) set('limiter', 'Limiter (the discipline given extra time)', oneOf('Limiter', input.limiter, ['none', 'swim', 'bike', 'run'] as const));
  if ('max_weekly_hours' in input) set('maxWeeklyHours', 'Maximum weekly hours', range('Maximum weekly hours', input.max_weekly_hours, 3, 35));
  if ('current_weekly_hours' in input) set('currentWeeklyHours', 'Current weekly hours', range('Current weekly hours', input.current_weekly_hours, 0, 35));
  if ('protect_rest_day' in input) set('restDay', 'Protected rest day', !!input.protect_rest_day, (v) => (v ? 'on' : 'off'));
  if ('strength_equipment' in input) set('strengthEquipment', 'Strength equipment', oneOf('Strength equipment', input.strength_equipment, ['gym', 'home'] as const));
  if ('bike_targets' in input) set('bikeTarget', 'Bike targets', oneOf('Bike targets', input.bike_targets, ['power', 'hr'] as const));
  if ('run_targets' in input) set('runTarget', 'Run targets', oneOf('Run targets', input.run_targets, ['power', 'pace', 'hr'] as const));
  const cb = { ...p.comeback };
  if ('weeks_off' in input) cb.weeksOff = range('Weeks off', input.weeks_off, 0, 104, true);
  if ('resumed_on' in input) {
    const d = String(input.resumed_on);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) throw new Error('The date training resumed must be YYYY-MM-DD.');
    cb.resumedOn = d;
  }
  if (cb.weeksOff !== p.comeback.weeksOff || cb.resumedOn !== p.comeback.resumedOn) {
    out.push(`Return to training: ${p.comeback.weeksOff} weeks off${p.comeback.resumedOn ? `, resumed ${p.comeback.resumedOn}` : ''} → ${cb.weeksOff} weeks off${cb.resumedOn ? `, resumed ${cb.resumedOn}` : ''}.`);
    // A changed definition restarts the block's count from the new facts.
    p.comeback = { ...cb, planStart: undefined };
  }
  return out;
}

/** Threshold values the athlete has stated (or a test result they report). */
export function applyThresholds(s: State, input: Record<string, unknown>, today: string): string[] {
  const p = s.profile, out: string[] = [];
  const set = (key: 'ftp' | 'runPower' | 'runPaceSecPerKm' | 'cssSecPer100' | 'bikeLthr' | 'runLthr' | 'weightKg', label: string, value: number, show: (v: number) => string) => {
    if (p[key] === value) return;
    out.push(`${label}: ${p[key] ? show(p[key]!) : 'not set'} → ${show(value)}.`);
    p[key] = value;
  };
  const w = (v: number) => `${v} W`, bpm = (v: number) => `${v} bpm`;
  if ('ftp' in input) set('ftp', 'Bike FTP', range('FTP', input.ftp, 80, 600), w);
  if ('run_power' in input) set('runPower', 'Run threshold power', range('Run threshold power', input.run_power, 100, 700), w);
  if ('run_pace_sec_per_km' in input) set('runPaceSecPerKm', 'Run threshold pace', range('Run threshold pace', input.run_pace_sec_per_km, 150, 480, true), (v) => `${mmss(v)}/km`);
  if ('css_sec_per_100m' in input) set('cssSecPer100', 'Swim CSS', range('Swim CSS', input.css_sec_per_100m, 55, 200, true), (v) => `${mmss(v)}/100 m`);
  if ('bike_lthr' in input) set('bikeLthr', 'Bike LTHR', range('Bike LTHR', input.bike_lthr, 90, 220, true), bpm);
  if ('run_lthr' in input) set('runLthr', 'Run LTHR', range('Run LTHR', input.run_lthr, 90, 220, true), bpm);
  if ('weight_kg' in input) set('weightKg', 'Weight', range('Weight', input.weight_kg, 35, 150), (v) => `${v} kg`);
  if (out.length) recordThresholds(s, today);
  return out;
}

/** The usual week: time per weekday, pool and gym access, and the days the athlete has fixed. */
export function applyWeeklyAvailability(s: State, input: Record<string, unknown>): string[] {
  const a = s.availability, out: string[] = [];
  const before = JSON.stringify([a.days, a.fixed ?? {}]);
  const days = a.days.map((d) => ({ ...d }));
  const fixed: FixedDays = { ...(a.fixed ?? {}) };
  for (const e of Array.isArray(input.days) ? (input.days as Record<string, unknown>[]) : []) {
    const i = dayIdx(e.day), d = days[i];
    if (e.no_limit && e.minutes != null) throw new Error(`${DAY_NAMES[i]}: give either minutes or no_limit, not both.`);
    if (e.no_limit) d.minutes = null;
    else if (e.minutes != null) d.minutes = range(`${DAY_NAMES[i]} minutes`, e.minutes, 0, 600, true);
    if (e.pool != null) d.pool = !!e.pool;
    if (e.gym != null) d.gym = !!e.gym;
  }
  const f = (input.fixed ?? {}) as Record<string, unknown>;
  const list = (v: unknown) => [...new Set((Array.isArray(v) ? v : []).map(dayIdx))].sort();
  if ('swim' in f) fixed.swim = list(f.swim).length ? list(f.swim) : undefined;
  if ('strength' in f) fixed.strength = list(f.strength).length ? list(f.strength) : undefined;
  if ('long_ride' in f) fixed.longRide = dayIdx(f.long_ride);
  if ('long_run' in f) fixed.longRun = dayIdx(f.long_run);
  if ('rest' in f) fixed.rest = dayIdx(f.rest);
  for (const k of Array.isArray(input.clear_fixed) ? (input.clear_fixed as string[]) : []) {
    const key = ({ swim: 'swim', strength: 'strength', long_ride: 'longRide', long_run: 'longRun', rest: 'rest' } as Record<string, keyof FixedDays>)[k];
    if (!key) throw new Error(`Cannot clear "${k}": use swim, strength, long_ride, long_run or rest.`);
    delete fixed[key];
  }
  // Contradictions would leave the planner nothing sensible to do.
  const name = (i: number) => DAY_NAMES[i];
  if (fixed.rest != null) {
    for (const [what, v] of [['a swim day', fixed.swim?.includes(fixed.rest)], ['a strength day', fixed.strength?.includes(fixed.rest)], ['the long ride day', fixed.longRide === fixed.rest], ['the long run day', fixed.longRun === fixed.rest]] as const)
      if (v) throw new Error(`${name(fixed.rest)} cannot be both the rest day and ${what}.`);
    if (days[fixed.rest].minutes != null && days[fixed.rest].minutes! > 0) throw new Error(`${name(fixed.rest)} is the rest day but has a ${days[fixed.rest].minutes}-minute limit; set it to unavailable or choose another rest day.`);
  }
  if (fixed.longRide != null && fixed.longRide === fixed.longRun) throw new Error(`The long ride and the long run cannot both be on ${name(fixed.longRide)}.`);
  for (const [i, d] of days.entries()) if (d.minutes === 0 && ((fixed.swim ?? []).includes(i) || fixed.longRide === i || fixed.longRun === i || (fixed.strength ?? []).includes(i))) throw new Error(`${name(i)} is set to unavailable but also holds a fixed session.`);
  a.days = days;
  if (Object.keys(fixed).some((k) => fixed[k as keyof FixedDays] !== undefined)) a.fixed = fixed; else delete a.fixed;
  if (JSON.stringify([a.days, a.fixed ?? {}]) === before) return [];
  const lim = (d: { minutes: number | null }) => (d.minutes == null ? 'no limit' : d.minutes === 0 ? 'unavailable' : `${d.minutes} min`);
  out.push(`Weekly pattern: ${a.days.map((d, i) => `${DAY_NAMES[i]} ${lim(d)}${d.pool ? '' : ', no pool'}${d.gym ? '' : ', no gym'}`).join('; ')}.`);
  const fx = a.fixed ?? {};
  const fixedText = [fx.swim?.length && `swims ${fx.swim.map(name).join('/')}`, fx.strength?.length && `strength ${fx.strength.map(name).join('/')}`, fx.longRide != null && `long ride ${name(fx.longRide)}`, fx.longRun != null && `long run ${name(fx.longRun)}`, fx.rest != null && `rest ${name(fx.rest)}`].filter(Boolean);
  out.push(fixedText.length ? `Fixed days: ${fixedText.join(', ')}.` : 'No fixed days.');
  return out;
}

const PROTOCOL_INPUT: Record<string, keyof Protocol> = {
  intensity_model: 'intensityModel', quality_per_week: 'qualityPerWeek', strength_per_week: 'strengthPerWeek', strength_block: 'strengthBlock',
  taper_weeks: 'taperWeeks', long_ride_max_minutes: 'longRideMaxMin', long_run_max_minutes: 'longRunMaxMin', swims_per_week: 'swimsPerWeek',
};
/** The plan's rules (intensity model, quality and strength frequency, taper, long-session caps, swims). */
export function applyProtocol(s: State, input: Record<string, unknown>): string[] {
  const p = s.profile, next: Record<string, unknown> = { ...(p.protocol ?? {}) };
  for (const [arg, key] of Object.entries(PROTOCOL_INPUT)) if (arg in input && input[arg] !== undefined) next[key] = checkKnob(key, input[arg]);
  for (const r of Array.isArray(input.reset) ? (input.reset as string[]) : []) {
    const key = PROTOCOL_INPUT[r];
    if (!key) throw new Error(`Cannot reset "${r}": use ${Object.keys(PROTOCOL_INPUT).join(', ')}.`);
    delete next[key];
  }
  if (JSON.stringify(next) === JSON.stringify(p.protocol ?? {})) return [];
  const was = describeProtocol(p.protocol);
  p.protocol = Object.keys(next).length ? (next as Protocol) : undefined;
  void PROTOCOL_KEYS;
  return [`Plan rules: ${was} → ${describeProtocol(p.protocol)}.`];
}

export function validateExercises(raw: unknown): Exercise[] {
  if (!Array.isArray(raw) || raw.length < 3 || raw.length > 12) throw new Error('A strength session needs 3 to 12 exercises.');
  return raw.map((e: any, i) => {
    const name = String(e?.name ?? '').trim(), sets = String(e?.sets ?? '').trim(), load = String(e?.load ?? '').trim();
    if (!name || !sets || !load) throw new Error(`Exercise ${i + 1} needs a name, sets × reps and a load or intent.`);
    return { name: name.slice(0, 80), sets: sets.slice(0, 40), load: load.slice(0, 80), ...(e?.note ? { note: String(e.note).slice(0, 160) } : {}) };
  });
}

/** Replace the built-in exercises for every future strength session (A, B or both), or go back to the built-in ones. */
export function applyStrengthTemplate(s: State, input: Record<string, unknown>): string[] {
  const variants = input.variant === 'both' ? (['A', 'B'] as const) : ([oneOf('Variant', input.variant, ['A', 'B'] as const)] as const);
  const t = { ...(s.profile.strengthTemplate ?? {}) };
  const out: string[] = [];
  if (input.reset) {
    for (const v of variants) if (t[v]) { delete t[v]; out.push(`Strength ${v}: back to the built-in programme.`); }
  } else {
    const ex = validateExercises(input.exercises);
    for (const v of variants) { t[v] = ex; out.push(`Strength ${v}: custom session of ${ex.length} exercises (${ex.map((e) => e.name).join('; ')}).`); }
  }
  s.profile.strengthTemplate = t.A || t.B ? t : undefined;
  return out;
}

/** Standing preferences the coach keeps in mind in every conversation. */
export function applyNotes(s: State, input: Record<string, unknown>): string[] {
  const text = String(input.notes ?? '').trim().slice(0, 1500);
  if (text === (s.profile.coachNotes ?? '')) return [];
  s.profile.coachNotes = text || undefined;
  return [text ? 'Updated the standing notes the coach keeps.' : 'Cleared the standing notes.'];
}

// The plan's tunable rules ("protocol"): validation and a plain-language description. Kept separate
// from the planner so the settings page, the API and the coach all apply the same limits.
import type { Protocol, StrengthBlockId } from './types.ts';

export const PROTOCOL_KEYS = ['intensityModel', 'qualityPerWeek', 'strengthPerWeek', 'strengthBlock', 'taperWeeks', 'longRideMaxMin', 'longRunMaxMin', 'swimsPerWeek'] as const;
export const STRENGTH_BLOCK_IDS: StrengthBlockId[] = ['adaptation', 'max', 'power', 'maintenance'];

const RANGE: Record<string, [number, number, string]> = {
  qualityPerWeek: [1, 4, 'Hard sessions per week'], strengthPerWeek: [0, 3, 'Strength sessions per week'], taperWeeks: [0, 3, 'Taper weeks'],
  longRideMaxMin: [60, 480, 'Longest ride (minutes)'], longRunMaxMin: [40, 240, 'Longest run (minutes)'], swimsPerWeek: [1, 5, 'Swims per week'],
};

/** Validate one knob; throws a message fit to show the athlete. */
export function checkKnob(key: string, value: unknown): number | string {
  if (key === 'intensityModel') {
    if (value !== 'pyramidal' && value !== 'polarised') throw new Error('Intensity model must be "pyramidal" or "polarised".');
    return value;
  }
  if (key === 'strengthBlock') {
    if (!STRENGTH_BLOCK_IDS.includes(value as StrengthBlockId)) throw new Error(`Strength block must be one of ${STRENGTH_BLOCK_IDS.join(', ')}.`);
    return value as string;
  }
  const r = RANGE[key];
  if (!r) throw new Error(`Unknown setting "${key}".`);
  const n = Number(value);
  if (!Number.isInteger(n) || n < r[0] || n > r[1]) throw new Error(`${r[2]} must be a whole number from ${r[0]} to ${r[1]}.`);
  return n;
}

/** Clean a protocol from untrusted input: unknown keys and empty values are dropped, bad values rejected. */
export function normalizeProtocol(raw: unknown): Protocol | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, number | string> = {};
  for (const k of PROTOCOL_KEYS) {
    const v = (raw as Record<string, unknown>)[k];
    if (v === undefined || v === null || v === '' || v === 'auto') continue;
    try { out[k] = checkKnob(k, v); } catch { /* ignore an invalid value: the field stays automatic */ }
  }
  return Object.keys(out).length ? (out as Protocol) : undefined;
}

export function describeProtocol(p: Protocol | undefined): string {
  if (!p || !Object.keys(p).length) return 'defaults (pyramidal intensity, strength and taper by phase, long-session caps by race distance)';
  const bits: string[] = [];
  if (p.intensityModel) bits.push(`${p.intensityModel} intensity`);
  if (p.qualityPerWeek != null) bits.push(`at most ${p.qualityPerWeek} hard session${p.qualityPerWeek === 1 ? '' : 's'}/week`);
  if (p.strengthPerWeek != null) bits.push(`${p.strengthPerWeek} strength session${p.strengthPerWeek === 1 ? '' : 's'}/week`);
  if (p.strengthBlock) bits.push(`strength block forced to ${p.strengthBlock}`);
  if (p.taperWeeks != null) bits.push(`${p.taperWeeks}-week taper`);
  if (p.longRideMaxMin != null) bits.push(`long ride capped at ${p.longRideMaxMin} min`);
  if (p.longRunMaxMin != null) bits.push(`long run capped at ${p.longRunMaxMin} min`);
  if (p.swimsPerWeek != null) bits.push(`${p.swimsPerWeek} swims/week`);
  return bits.join(', ');
}

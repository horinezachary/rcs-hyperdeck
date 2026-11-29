// Health rules: turn what a deck reports into alerts. Alerts keep the time they were first raised.
import { fmtLeft, worstSeverity, type Alert, type DeckView, type Severity } from './shared.js';

export interface Limits {
  /** Warn when the active disk has less recording time than this; critical while recording. */
  timeLeftMinutes: number;
}

export const DEFAULT_LIMITS: Limits = { timeLeftMinutes: 10 };
export const LIMIT_RANGES: Record<keyof Limits, [number, number]> = { timeLeftMinutes: [1, 240] };

export function cleanLimits(l: unknown): Limits {
  const given = (l && typeof l === 'object' ? l : {}) as Record<string, unknown>;
  const out = { ...DEFAULT_LIMITS };
  for (const k of Object.keys(LIMIT_RANGES) as (keyof Limits)[]) {
    const v = given[k];
    const [lo, hi] = LIMIT_RANGES[k];
    if (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi) out[k] = v;
  }
  return out;
}

type Raw = Omit<Alert, 'since'>;

export function deckAlerts(d: Omit<DeckView, 'alerts' | 'severity'>, l: Limits): Raw[] {
  const out: Raw[] = [];
  const add = (rule: string, severity: Raw['severity'], message: string, sub = '') => out.push({ key: `${rule}${sub}`, rule, severity, message: `${d.name}: ${message}` });

  if (d.connection === 'busy') {
    add('busy', 'warning', 'another controller is connected, so this deck can’t be read. Free it, then Reconnect in Setup');
    return out;
  }
  if (d.connection !== 'connected') {
    // Only once a try has failed: a deck being read for the first time is not an alert yet.
    if (d.lastError) add('reach', 'critical', `not answering (${d.lastError})`);
    return out;
  }
  if (d.remote === false) add('remote', 'warning', 'remote control is off on the deck, so it can’t take commands');

  for (const s of d.slots) if (s.status === 'error') add('disk', 'critical', `disk error in slot ${s.id}`, `:${s.id}`);
  const mounted = d.slots.filter((s) => s.status === 'mounted');
  const active = d.slots.find((s) => s.id === d.slotId);
  if (d.slots.length && !mounted.length && !d.slots.some((s) => s.status === 'mounting')) add('nodisk', 'warning', 'no disk in any slot');
  else if (d.slotId === null || (active && active.status === 'empty')) add('nodisk', 'warning', 'no disk in the active slot');

  const recording = d.status === 'record';
  if (d.timeLeft !== null && active?.status === 'mounted') {
    const limit = l.timeLeftMinutes * 60;
    if (d.timeLeft <= 0) add('time', recording ? 'critical' : 'warning', 'the disk is full');
    else if (d.timeLeft < limit) add('time', recording ? 'critical' : 'warning', `${fmtLeft(d.timeLeft)} of recording time left${recording ? '' : ' on the disk'}`);
  }
  // Only decks that report the input's format (newer models) can say there is no signal.
  if (d.inputVideoFormat !== null && /^(none|)$/i.test(d.inputVideoFormat)) add('input', recording ? 'critical' : 'warning', 'no video input');
  return out;
}

export function evaluate(d: Omit<DeckView, 'alerts' | 'severity'>, l: Limits, previous: Alert[], now: number): { alerts: Alert[]; severity: Severity } {
  const was = new Map(previous.map((a) => [a.key, a]));
  const alerts = deckAlerts(d, l).map((a) => {
    const old = was.get(a.key);
    return { ...a, since: old && old.severity === a.severity ? old.since : now };
  });
  const severity: Severity = d.connection !== 'connected' && !d.lastSeen && !alerts.length ? 'unknown' : alerts.length ? worstSeverity(alerts.map((a) => a.severity)) : 'ok';
  return { alerts, severity };
}

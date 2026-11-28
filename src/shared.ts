// The shapes the module shows. Everything here is read from the decks and lives in memory only: nothing
// read from a HyperDeck is saved.

import type { Clip } from './hyperdeck/protocol.js';

export type Severity = 'ok' | 'warning' | 'critical' | 'unknown';
export type Connection = 'connected' | 'connecting' | 'disconnected' | 'busy';

export interface Alert {
  key: string;
  rule: string;
  severity: 'warning' | 'critical';
  message: string;
  since: number;
}

export interface SlotView {
  id: number;
  status: string;
  volumeName: string;
  /** Seconds of recording left on this disk, at the deck's current format. */
  recordingTime: number | null;
  videoFormat: string;
}

export interface DeckView {
  id: string;
  host: string;
  port: number;
  /** The label from Setup, else the deck's own name, else its model. */
  name: string;
  connection: Connection;
  statusText: string;
  lastError: string;
  lastSeen: number;
  model: string;
  deckName: string;
  protocolVersion: string;
  softwareVersion: string;
  slotCount: number;
  remote: boolean | null;
  status: string;
  speed: number;
  slotId: number | null;
  clipId: number | null;
  loop: boolean;
  singleClip: boolean;
  timecode: string;
  displayTimecode: string;
  videoFormat: string;
  inputVideoFormat: string | null;
  videoInput: string;
  fileFormat: string;
  slots: SlotView[];
  clipCount: number;
  /** The clip the deck is on. */
  clip: Clip | null;
  /** Recording time left on the active slot, in seconds. */
  timeLeft: number | null;
  /** Recording time left on every mounted disk. */
  totalTimeLeft: number | null;
  alerts: Alert[];
  severity: Severity;
}

export type ControlRequest =
  | { action: 'play'; loop?: boolean; single?: boolean }
  | { action: 'stop' }
  | { action: 'record'; name?: string }
  | { action: 'goto'; clip: number }
  | { action: 'step'; by: 1 | -1 }
  | { action: 'loop'; value: boolean }
  | { action: 'single'; value: boolean }
  | { action: 'slot'; slot: number };

export const SEVERITY_ORDER: Severity[] = ['ok', 'unknown', 'warning', 'critical'];
export function worstSeverity(list: Severity[]): Severity {
  return list.reduce<Severity>((w, s) => (SEVERITY_ORDER.indexOf(s) > SEVERITY_ORDER.indexOf(w) ? s : w), 'ok');
}

/** Seconds as "2h 05m", "12m", "45s". */
export function fmtLeft(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '–';
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m) return `${m}m`;
  return `${s}s`;
}

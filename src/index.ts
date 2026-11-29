// HyperDeck: watches and plays Blackmagic HyperDeck disk recorders over the HyperDeck Ethernet Protocol
// (text over TCP 9993). For each deck it shows what it is doing (recording, playing, stopped), the clip and
// timecode, the slot and its recording time left, the video format and input, and alerts for low recording
// time, missing or failed disks, no input, remote control turned off and a deck that stops answering.
//
// The deck is the source of truth. Everything read is kept only in memory: state holds which deck the panel
// and keys work on, config holds the deck list, the time-left limit and the Allow controls switch. Starting,
// restoring a save, resuming after a power cut and reconnecting only read (and ask the deck, with `notify`, to
// push its changes). A command goes out only when the operator asks, and only with Allow controls on (off by
// default). RECORD always asks first (a second press within 3 seconds, or a dialog on screen), and so does
// STOP while the deck records. The other keys act on one press. The module never formats a disk and never
// turns the deck's remote control on.
//
// Decks from before 2023 take one controller at a time. If an ATEM or Companion already holds one, the deck
// refuses this module and it waits: Setup says so and has Reconnect. It does not keep retrying.
//
// The protocol has no login, so the module holds no secrets.
//
// Stream Deck (5 × 3):
//   keys 1-5   decks; press to select (key 5 pages with more than 5). Red while recording, with time left
//   key 6      previous clip            key 7   next clip
//   key 8      loop on / off            key 9   single clip on / off (held for the next PLAY when stopped)
//   key 10     next slot with a disk
//   key 11     time left on the selected deck's disk; press for the Decks view
//   key 12     the clip and timecode; press for the Clips view
//   key 13     RECORD (arms: press again within 3 s)
//   key 14     STOP (arms while recording)
//   key 15     PLAY
//
// On a larger deck (controller 0.21.0+) the top row holds more decks, the controls start the second row, the
// keys after them cue clips directly (the last pages), and the bottom row ends with RECORD, STOP and PLAY.

import { randomBytes } from 'node:crypto';
import { defineModule, type Ctx, type KeySetParams } from '@rcs/module-sdk';
import { ControlError, Decks, describe, type DeckConfig, type DeckEvent } from './decks.js';
import { DEFAULT_PORT, formatName } from './hyperdeck/protocol.js';
import { cleanLimits, LIMIT_RANGES, type Limits } from './rules.js';
import { fmtLeft, worstSeverity, type ControlRequest, type DeckView, type Severity } from './shared.js';

export interface State {
  /** The deck the panel and keys work on (its id in config). */
  deck: string;
}

export interface DeckEntry {
  id: string;
  host: string;
  port: number;
  /** Shown instead of the deck's own name. Empty: the deck's name. */
  label: string;
}

export interface Config {
  decks: DeckEntry[];
  limits: Limits;
  /** Lets the operator send commands. Off: the module only reads. */
  allowControls: boolean;
}

type C = Ctx<State, Config>;
export type View = 'decks' | 'clips' | 'alerts' | 'setup';
const VIEWS: View[] = ['decks', 'clips', 'alerts', 'setup'];

export interface Grid {
  columns: number;
  rows: number;
}

/** The deck as the controller describes it. Older controllers send no size: 5 × 3. */
export function grid(ctx: { host: { deck: { columns?: number; rows?: number } } }): Grid {
  return { columns: ctx.host.deck.columns ?? 5, rows: ctx.host.deck.rows ?? 3 };
}

export interface Layout {
  keys: number;
  /** Deck keys; the last pages when there are more decks than keys. */
  decks: number[];
  prev: number;
  next: number;
  loop: number;
  single: number;
  slot: number;
  /** Clip keys (larger decks only); the last pages. */
  clips: number[];
  timeLeft: number;
  clip: number;
  record: number;
  stop: number;
  play: number;
}

/** Where everything goes on a deck of this size. On 5 × 3: keys 1-15 as in the header. */
export function layout(g: Grid): Layout {
  const C = Math.max(5, g.columns);
  const keys = C * Math.max(3, g.rows);
  const bottom = keys - C;
  const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
  return {
    keys,
    decks: range(0, C),
    prev: C,
    next: C + 1,
    loop: C + 2,
    single: C + 3,
    slot: C + 4,
    clips: range(C + 5, bottom),
    timeLeft: bottom,
    clip: bottom + 1,
    record: keys - 3,
    stop: keys - 2,
    play: keys - 1
  };
}
/** The 5 × 3 layout, 0-based. */
export const KEY = layout({ columns: 5, rows: 3 });

export const MAX_DECKS = 8;
export const CONFIRM_MS = 3000;
/** Clips sent to a UI per deck: keeps a message under the 64 KB limit. */
const UI_CLIPS = 300;
const pollMs = () => Number(process.env.RCS_HYPERDECK_POLL_MS) || 1000;
const slotPollMs = () => Number(process.env.RCS_HYPERDECK_SLOT_MS) || 5000;
const retryMs = () => Number(process.env.RCS_HYPERDECK_RETRY_MS) || 2000;

const ACCENT = '#FFA200';
const ON_ACCENT = '#16181C';
const REC = '#C8281E';
const ON_REC = '#FFFFFF';
const PLAYING = '#1F8A4C';
const CRIT = '#7A2620';
const WARN = '#5A400E';
const ARMED = '#3A2A0E';

interface Armed {
  key: number;
  deck: string;
  req: ControlRequest;
  what: string;
  timer: NodeJS.Timeout;
}

interface Runtime {
  decks: Decks;
  view: View;
  deckPage: number;
  clipPage: number;
  armed: Armed | null;
  /** Loop and single clip for the next PLAY, per deck, set while the deck is stopped. Not saved. */
  pending: Map<string, { loop?: boolean; single?: boolean }>;
  drawTimer: NodeJS.Timeout | null;
  lastFaces: string;
}
let rt: Runtime | null = null;

/** Config edits run one after another, so two quick adds from a UI never overwrite each other. */
let configChain: Promise<unknown> = Promise.resolve();
function serial(fn: () => Promise<void>): Promise<void> {
  const next = configChain.then(fn, fn);
  configChain = next.catch(() => {});
  return next;
}

const ADDRESS_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$|^\[?[0-9A-Fa-f:]+\]?$/;
export const validAddress = (a: unknown): a is string => typeof a === 'string' && a !== '' && ADDRESS_RE.test(a);
const validPort = (p: unknown): p is number => Number.isInteger(p) && (p as number) >= 1 && (p as number) <= 65535;

function cleanEntry(d: any): DeckEntry | null {
  if (!d || typeof d.id !== 'string' || !validAddress(d.host)) return null;
  return { id: d.id, host: d.host, port: validPort(d.port) ? d.port : DEFAULT_PORT, label: typeof d.label === 'string' ? d.label.slice(0, 40) : '' };
}

export function cfg(ctx: C): Config {
  const c = (ctx.config ?? {}) as Partial<Config>;
  return {
    decks: Array.isArray(c.decks) ? c.decks.map(cleanEntry).filter((d): d is DeckEntry => !!d).slice(0, MAX_DECKS) : [],
    limits: cleanLimits(c.limits),
    allowControls: c.allowControls ?? false
  };
}

const toDeck = (e: DeckEntry): DeckConfig => ({ id: e.id, host: e.host, port: e.port, ...(e.label ? { label: e.label } : {}) });
const short = (s: string | undefined, n: number): string => [...(s ?? '')].slice(0, n).join('');
const quiet = (p: Promise<unknown>): void => void p.catch(() => {});
const decks = (): DeckView[] => rt?.decks.views() ?? [];

function current(ctx: C): DeckView | undefined {
  const list = decks();
  return list.find((d) => d.id === ctx.state.value.deck) ?? list[0];
}

const recording = (d: DeckView | undefined) => d?.connection === 'connected' && d.status === 'record';
const playing = (d: DeckView | undefined) => d?.connection === 'connected' && (d.status === 'play' || d.status === 'forward' || d.status === 'rewind' || d.status === 'shuttle');

/** Loop and single clip as the next PLAY would send them: held options first, else what the deck reports. */
function playOptions(d: DeckView): { loop: boolean; single: boolean; held: boolean } {
  const p = rt?.pending.get(d.id);
  const loop = p?.loop ?? d.loop;
  const single = p?.single ?? d.singleClip;
  return { loop, single, held: !!p && (loop !== d.loop || single !== d.singleClip) };
}

function overall(list: DeckView[]): Severity {
  if (!list.length) return 'unknown';
  const known = list.filter((d) => d.severity !== 'unknown').map((d) => d.severity);
  return known.length ? worstSeverity(known) : 'unknown';
}

function activeAlerts() {
  const rank = (s: string) => (s === 'critical' ? 0 : 1);
  return decks()
    .flatMap((d) => d.alerts.map((a) => ({ ...a, deck: d.id, deckName: d.name })))
    .sort((a, b) => rank(a.severity) - rank(b.severity) || b.since - a.since);
}

/** The next slot with a disk after the active one, or null. */
function nextSlot(d: DeckView): number | null {
  const mounted = d.slots.filter((s) => s.status === 'mounted').map((s) => s.id);
  if (!mounted.length) return null;
  const after = mounted.find((id) => id > (d.slotId ?? 0));
  const n = after ?? mounted[0]!;
  return n === d.slotId ? null : n;
}

export function snapshot(ctx: C) {
  const c = cfg(ctx);
  const list = decks();
  const cur = current(ctx);
  return {
    type: 'snapshot',
    view: rt?.view ?? 'decks',
    allowControls: c.allowControls,
    limits: c.limits,
    limitRanges: LIMIT_RANGES,
    severity: overall(list),
    decks: list.map((d) => {
      const o = playOptions(d);
      return { ...d, formatName: formatName(d.videoFormat), playLoop: o.loop, playSingle: o.single, held: o.held, nextSlot: nextSlot(d) };
    }),
    entries: c.decks,
    current: cur?.id ?? '',
    alerts: activeAlerts(),
    events: rt?.decks.recentEvents(80) ?? [],
    armed: rt?.armed ? { key: rt.armed.key, deck: rt.armed.deck, action: rt.armed.req.action, what: rt.armed.what } : null
  };
}

function clipsMessage(id: string) {
  const { clips, count } = rt?.decks.clips(id) ?? { clips: [], count: 0 };
  return { type: 'clips', deck: id, count, clips: clips.slice(0, UI_CLIPS).map((x) => ({ ...x, name: short(x.name, 80) })) };
}

// ---- keys --------------------------------------------------------------------------------------

function paging(n: number, slots: number): { perPage: number; pages: number } {
  const perPage = n > slots ? slots - 1 : slots;
  return { perPage: Math.max(1, perPage), pages: Math.max(1, Math.ceil(n / Math.max(1, perPage))) };
}

/** The command a key sends now, or null when it has nothing to do. */
export function commandFor(ctx: C, index: number): ControlRequest | null {
  const d = current(ctx);
  if (!rt || !d || d.connection !== 'connected') return null;
  const L = layout(grid(ctx));
  const rec = recording(d);
  const o = playOptions(d);
  if (index === L.play) return rec || !d.clipCount ? null : { action: 'play', loop: o.loop, single: o.single };
  if (index === L.stop) return d.status && d.status !== 'stopped' ? { action: 'stop' } : null;
  if (index === L.record) return rec || d.timeLeft === 0 ? null : { action: 'record' };
  if (rec) return null;
  if (index === L.prev) return d.clipCount && (d.clipId ?? 1) > 1 ? { action: 'step', by: -1 } : null;
  if (index === L.next) return d.clipCount && (d.clipId ?? 0) < d.clipCount ? { action: 'step', by: 1 } : null;
  if (index === L.loop) return { action: 'loop', value: !o.loop };
  if (index === L.single) return { action: 'single', value: !o.single };
  if (index === L.slot) {
    const n = nextSlot(d);
    return n === null ? null : { action: 'slot', slot: n };
  }
  const ci = L.clips.indexOf(index);
  if (ci >= 0) {
    const clips = rt.decks.clips(d.id).clips;
    const { perPage, pages } = paging(clips.length, L.clips.length);
    if (ci === L.clips.length - 1 && pages > 1) return null;
    const clip = clips[Math.min(rt.clipPage, pages - 1) * perPage + ci];
    return clip ? { action: 'goto', clip: clip.id } : null;
  }
  return null;
}

/** RECORD always asks first, and so does STOP while recording. Everything else acts on one press. */
export const needsConfirm = (d: DeckView | undefined, req: ControlRequest) => req.action === 'record' || (req.action === 'stop' && recording(d));

function keyFaces(ctx: C): KeySetParams[] {
  const c = cfg(ctx);
  const list = decks();
  const d = current(ctx);
  const L = layout(grid(ctx));
  const faces: KeySetParams[] = [];
  const blank = (index: number): KeySetParams => ({ index });
  const allow = c.allowControls;
  const armed = rt?.armed?.key ?? -1;

  // Decks
  const { perPage, pages } = paging(list.length, L.decks.length);
  const page = Math.min(rt?.deckPage ?? 0, pages - 1);
  for (const [i, k] of L.decks.entries()) {
    if (i === L.decks.length - 1 && pages > 1) {
      faces.push({ index: k, label: 'MORE ▶', sublabel: `${page + 1} of ${pages}` });
      continue;
    }
    const x = list[page * perPage + i];
    if (!x) {
      faces.push(blank(k));
      continue;
    }
    const sel = x.id === d?.id;
    const rec = recording(x);
    let sub: string;
    if (x.connection === 'busy') sub = 'IN USE';
    else if (x.connection !== 'connected') sub = 'OFFLINE';
    else if (rec) sub = `REC ${fmtLeft(x.timeLeft)}`;
    else if (playing(x)) sub = 'PLAYING';
    else if (x.alerts.length) sub = `${x.alerts.length} ALERT${x.alerts.length === 1 ? '' : 'S'}`;
    else sub = x.status ? short(x.status.toUpperCase(), 12) : '';
    const bg = rec ? REC : sel ? ACCENT : x.severity === 'critical' ? CRIT : x.severity === 'warning' ? WARN : undefined;
    const fg = rec ? (sel ? '#FFE2B0' : ON_REC) : sel ? ON_ACCENT : undefined;
    faces.push({ index: k, label: short((sel && rec ? '• ' : '') + x.name.toUpperCase(), 10), sublabel: short(sub, 12), ...(bg ? { background: bg } : {}), ...(fg ? { color: fg } : {}) });
  }

  const cmd = (index: number, label: string, sublabel: string, on = false, onBg = ACCENT, onColor = ON_ACCENT): KeySetParams => {
    if (!d) return blank(index);
    const req = commandFor(ctx, index);
    if (!allow) return { index, label, sublabel };
    if (armed === index) return { index, label, sublabel: 'PRESS AGAIN', background: ARMED, color: '#FFE2B0' };
    if (!req) return { index, label, sublabel: sublabel || '–', ...(on ? { background: onBg, color: onColor } : {}) };
    return { index, label, sublabel, ...(on ? { background: onBg, color: onColor } : {}) };
  };

  const live = d && d.connection === 'connected';
  const o = d ? playOptions(d) : { loop: false, single: false, held: false };
  if (live) {
    faces.push(cmd(L.prev, '◀ CLIP', d.clipId && d.clipId > 1 ? `TO ${d.clipId - 1}` : ''));
    faces.push(cmd(L.next, 'CLIP ▶', d.clipId && d.clipId < d.clipCount ? `TO ${d.clipId + 1}` : ''));
    faces.push(cmd(L.loop, 'LOOP', `${o.loop ? 'ON' : 'OFF'}${o.held ? ' · NEXT' : ''}`, o.loop));
    faces.push(cmd(L.single, 'SINGLE', `${o.single ? 'ON' : 'OFF'}${o.held ? ' · NEXT' : ''}`, o.single));
    const active = d.slots.find((s) => s.id === d.slotId);
    faces.push(cmd(L.slot, d.slotId ? `SLOT ${d.slotId}` : 'SLOT', active?.status === 'mounted' ? short(active.volumeName.toUpperCase() || 'DISK', 12) : 'NO DISK'));
  } else for (const k of [L.prev, L.next, L.loop, L.single, L.slot]) faces.push(blank(k));

  // Clip keys (larger decks)
  if (L.clips.length) {
    const clips = d && live ? (rt?.decks.clips(d.id).clips ?? []) : [];
    const cp = paging(clips.length, L.clips.length);
    const cpage = Math.min(rt?.clipPage ?? 0, cp.pages - 1);
    L.clips.forEach((index, k) => {
      if (k === L.clips.length - 1 && cp.pages > 1) return faces.push({ index, label: 'CLIPS ▶', sublabel: `${cpage + 1} of ${cp.pages}` });
      const clip = clips[cpage * cp.perPage + k];
      if (!clip) return faces.push(blank(index));
      const on = clip.id === d!.clipId;
      faces.push(cmd(index, `CLIP ${clip.id}`, short(clip.name.replace(/\.(mov|mxf|mp4)$/i, '').toUpperCase(), 12), on));
    });
  }

  // Bottom row
  if (d) {
    const sev = d.alerts.find((a) => a.rule === 'time')?.severity;
    faces.push({
      index: L.timeLeft,
      label: 'TIME LEFT',
      sublabel: live ? fmtLeft(d.timeLeft) : 'OFFLINE',
      ...(sev === 'critical' ? { background: CRIT } : sev === 'warning' ? { background: WARN } : {})
    });
    faces.push({ index: L.clip, label: live && d.clipId ? short(`CLIP ${d.clipId}`, 10) : 'CLIPS', sublabel: live ? short((d.displayTimecode || d.timecode).slice(0, 8), 12) : '' });
  } else {
    faces.push(blank(L.timeLeft), blank(L.clip));
  }
  for (let k = L.clip + 1; k < L.record; k++) faces.push(blank(k));
  if (live) {
    const rec = recording(d);
    faces.push(cmd(L.record, 'RECORD', rec ? 'RECORDING' : d.timeLeft === 0 ? 'DISK FULL' : fmtLeft(d.timeLeft), rec, REC, ON_REC));
    faces.push(cmd(L.stop, 'STOP', rec ? 'ENDS RECORD' : d.status === 'stopped' ? 'STOPPED' : ''));
    faces.push(cmd(L.play, 'PLAY', playing(d) ? `PLAYING${d.speed && d.speed !== 100 ? ` ${d.speed}%` : ''}` : rec ? '' : d.clipCount ? '' : 'NO CLIPS', playing(d), PLAYING, '#FFFFFF'));
  } else for (const k of [L.record, L.stop, L.play]) faces.push(blank(k));

  if (!allow && live) {
    const commands = new Set([L.prev, L.next, L.loop, L.single, L.slot, L.record, L.stop, L.play, ...L.clips]);
    for (const f of faces) {
      if (!commands.has(f.index) || !f.label || f.label === 'CLIPS ▶') continue;
      if (f.index === L.play) Object.assign(f, { label: 'VIEW ONLY', sublabel: 'see Setup' });
      delete f.background;
      delete f.color;
    }
  }
  return faces;
}

export async function draw(ctx: C, clientId?: string): Promise<void> {
  const snap = snapshot(ctx);
  if (!clientId && rt) {
    if (rt.drawTimer) clearTimeout(rt.drawTimer);
    rt.drawTimer = null;
    const faces = keyFaces(ctx);
    const json = JSON.stringify(faces);
    // Timecode changes every second: only send keys when something on them changed.
    if (json !== rt.lastFaces && ctx.keysOwned !== false) {
      rt.lastFaces = json;
      await ctx.keys.setMany(faces);
    }
  }
  await ctx.ui.send(snap, clientId);
}

function soon(ctx: C): void {
  if (!rt || rt.drawTimer) return;
  rt.drawTimer = setTimeout(() => {
    if (!rt) return;
    rt.drawTimer = null;
    quiet(reportStatus(ctx));
    quiet(draw(ctx));
  }, 120);
}

let lastStatus = '';
async function reportStatus(ctx: C): Promise<void> {
  const list = decks();
  let s: [Parameters<C['status']>[0], string];
  if (!list.length) s = ['disconnected', 'Add a HyperDeck in Setup'];
  else {
    const up = list.filter((d) => d.connection === 'connected').length;
    const rec = list.filter((d) => recording(d)).length;
    const n = activeAlerts().length;
    if (up === list.length) s = ['connected', rec ? `${rec} recording` : n ? `${n} alert${n === 1 ? '' : 's'}` : `${up} deck${up === 1 ? '' : 's'}`];
    else s = [up ? 'connecting' : 'disconnected', `${up} of ${list.length} decks connected`];
  }
  const key = s.join('|');
  if (key === lastStatus) return;
  lastStatus = key;
  await ctx.status(s[0], s[1]);
}

// ---- selection: the module's own state ---------------------------------------------------------

async function setView(ctx: C, v: unknown): Promise<void> {
  if (!rt || !VIEWS.includes(v as View)) return;
  rt.view = v as View;
  quiet(ctx.strip.select(rt.view));
  await draw(ctx);
}

async function selectDeck(ctx: C, id: unknown): Promise<void> {
  if (!rt || typeof id !== 'string' || !decks().some((d) => d.id === id)) return;
  if (ctx.state.value.deck !== id) {
    disarm();
    rt.clipPage = 0;
    await ctx.state.patch({ deck: id });
  }
  await draw(ctx);
}

// ---- setup: the module's own config, reads only ----------------------------------------------

function syncDecks(ctx: C): void {
  if (!rt) return;
  const c = cfg(ctx);
  rt.decks.limits = c.limits;
  rt.decks.setDecks(c.decks.map(toDeck));
  quiet(reportStatus(ctx));
}

async function addDeck(ctx: C, m: any): Promise<void> {
  if (!rt) return;
  const host = typeof m.host === 'string' ? m.host.trim() : '';
  if (!validAddress(host)) return ctx.notify('That is not an IP address or host name', 'warning');
  const port = m.port === undefined || m.port === '' || m.port === null || m.port === 0 ? DEFAULT_PORT : Number(m.port);
  if (!validPort(port)) return ctx.notify('Port must be 1 to 65535', 'warning');
  const c = cfg(ctx);
  if (c.decks.some((d) => d.host === host && d.port === port)) return ctx.notify(`${host} is already in the list`);
  if (c.decks.length >= MAX_DECKS) return ctx.notify(`Up to ${MAX_DECKS} decks`, 'warning');
  const id = randomBytes(4).toString('hex');
  const label = typeof m.label === 'string' ? m.label.trim().slice(0, 40) : '';
  await ctx.setConfig({ ...c, decks: [...c.decks, { id, host, port, label }] });
  await ctx.log('info', `Added HyperDeck ${host}${port === DEFAULT_PORT ? '' : `:${port}`}`);
  syncDecks(ctx);
  if (!ctx.state.value.deck) await ctx.state.patch({ deck: id });
  await draw(ctx);
}

async function editDeck(ctx: C, m: any): Promise<void> {
  const c = cfg(ctx);
  const e = c.decks.find((d) => d.id === m.id);
  if (!e || typeof m.label !== 'string') return;
  await ctx.setConfig({ ...c, decks: c.decks.map((d) => (d.id === e.id ? { ...d, label: m.label.trim().slice(0, 40) } : d)) });
  syncDecks(ctx);
  await draw(ctx);
}

async function removeDeck(ctx: C, id: unknown): Promise<void> {
  const c = cfg(ctx);
  const e = c.decks.find((d) => d.id === id);
  if (!rt || !e) return;
  await ctx.setConfig({ ...c, decks: c.decks.filter((d) => d.id !== e.id) });
  if (rt.armed?.deck === e.id) disarm();
  rt.pending.delete(e.id);
  await ctx.log('info', `Removed HyperDeck ${e.host}`);
  syncDecks(ctx);
  if (ctx.state.value.deck === e.id) await ctx.state.patch({ deck: cfg(ctx).decks[0]?.id ?? '' });
  await draw(ctx);
}

async function moveDeck(ctx: C, id: unknown, by: unknown): Promise<void> {
  const c = cfg(ctx);
  const i = c.decks.findIndex((d) => d.id === id);
  const j = i + (by === -1 ? -1 : 1);
  if (i < 0 || j < 0 || j >= c.decks.length) return;
  const list = [...c.decks];
  [list[i], list[j]] = [list[j]!, list[i]!];
  await ctx.setConfig({ ...c, decks: list });
  syncDecks(ctx);
  await draw(ctx);
}

async function setLimits(ctx: C, t: unknown): Promise<void> {
  const c = cfg(ctx);
  const given = (t && typeof t === 'object' ? t : {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(given)) {
    const range = LIMIT_RANGES[k as keyof Limits];
    if (!range) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < range[0] || v > range[1]) return ctx.notify(`Not saved: that limit must be from ${range[0]} to ${range[1]}`, 'warning');
  }
  const merged = cleanLimits({ ...c.limits, ...given });
  await ctx.setConfig({ ...c, limits: merged });
  if (rt) {
    rt.decks.limits = merged;
    rt.decks.refresh();
  }
  await ctx.notify(`Time-left alert set to ${merged.timeLeftMinutes} minutes`);
  await draw(ctx);
}

async function setAllow(ctx: C, on: unknown): Promise<void> {
  await ctx.setConfig({ ...cfg(ctx), allowControls: !!on });
  if (!on) {
    disarm();
    rt?.pending.clear();
  }
  await ctx.log('info', on ? 'Controls allowed' : 'Controls turned off: the module only reads');
  await draw(ctx);
}

// ---- operator actions: the only things that change a deck ---------------------------------------

function disarm(): void {
  if (!rt?.armed) return;
  clearTimeout(rt.armed.timer);
  rt.armed = null;
}

const whatFor = (deck: string, req: ControlRequest) => `${describe(req)} on ${rt?.decks.view(deck)?.name ?? 'the deck'}`;

const READ_ONLY = 'This module only reads. Turn on Allow controls in Setup to send commands.';

/** Sends an operator's command, or holds loop / single clip for the next PLAY when the deck isn't playing. */
async function send(ctx: C, deck: string, req: ControlRequest, who: string): Promise<boolean> {
  if (!rt) return false;
  if (!cfg(ctx).allowControls) {
    await ctx.notify(READ_ONLY, 'warning');
    return false;
  }
  const d = rt.decks.view(deck);
  if (!d) return false;
  if ((req.action === 'loop' || req.action === 'single') && !playing(d)) {
    // Loop and single clip are options of play: nothing to send until the operator presses PLAY.
    const p = { ...rt.pending.get(deck) };
    if (req.action === 'loop') p.loop = req.value;
    else p.single = req.value;
    rt.pending.set(deck, p);
    await draw(ctx);
    return true;
  }
  if (req.action === 'play') {
    const o = playOptions(d);
    req = { action: 'play', loop: req.loop ?? o.loop, single: req.single ?? o.single };
  }
  try {
    await rt.decks.control(deck, req);
    if (req.action === 'play' || req.action === 'loop' || req.action === 'single') rt.pending.delete(deck);
    await ctx.log('info', `${whatFor(deck, req)} (${who})`);
  } catch (e) {
    await ctx.notify(e instanceof ControlError ? e.message : `Not sent: ${(e as Error).message}`, 'error');
    await draw(ctx);
    return false;
  }
  await draw(ctx);
  return true;
}

/** RECORD, and STOP while recording, arm on the first press and act on a second within CONFIRM_MS. */
async function pressCommand(ctx: C, index: number): Promise<void> {
  if (!rt) return;
  const d = current(ctx);
  const req = commandFor(ctx, index);
  if (!d || !req) return;
  if (!cfg(ctx).allowControls) {
    disarm();
    await ctx.notify(READ_ONLY, 'warning');
    return;
  }
  if (!needsConfirm(d, req)) {
    disarm();
    await send(ctx, d.id, req, 'the panel keys');
    return;
  }
  const a = rt.armed;
  if (a && a.key === index && a.deck === d.id && a.req.action === req.action) {
    disarm();
    await draw(ctx);
    await send(ctx, d.id, req, 'the panel keys');
    return;
  }
  disarm();
  const r = rt;
  r.armed = {
    key: index,
    deck: d.id,
    req,
    what: whatFor(d.id, req),
    timer: setTimeout(() => {
      if (rt !== r || r.armed?.key !== index) return;
      r.armed = null;
      quiet(draw(ctx));
    }, CONFIRM_MS)
  };
  await draw(ctx); // the key and the screen say "press again"; nothing is sent yet
}

/** A control request from a UI, checked field by field. */
export function requestOf(m: any): ControlRequest | null {
  const n = (v: unknown, lo: number, hi: number) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
  switch (m?.action) {
    case 'play':
      return { action: 'play', ...(typeof m.loop === 'boolean' ? { loop: m.loop } : {}), ...(typeof m.single === 'boolean' ? { single: m.single } : {}) };
    case 'stop':
      return { action: 'stop' };
    case 'record':
      return { action: 'record', ...(typeof m.name === 'string' && m.name.trim() ? { name: m.name.slice(0, 200) } : {}) };
    case 'goto':
      return n(m.clip, 1, 9999) ? { action: 'goto', clip: m.clip } : null;
    case 'step':
      return m.by === 1 || m.by === -1 ? { action: 'step', by: m.by } : null;
    case 'loop':
    case 'single':
      return { action: m.action, value: !!m.value };
    case 'slot':
      return n(m.slot, 1, 8) ? { action: 'slot', slot: m.slot } : null;
  }
  return null;
}

export default defineModule<State, Config>({
  // The panel UI fills a taller screen too (1824×1080 on a 16:9 one). Controllers before 0.22.0 ignore it.
  fullPanel: true,
  // Every key of a larger deck: more decks and direct clip keys. Older controllers send 15 keys.
  fullDeck: true,

  // The Stream Deck changed size: an armed key may have moved and the pages changed.
  async deck(ctx) {
    if (!rt) return;
    disarm();
    rt.deckPage = 0;
    rt.clipPage = 0;
    rt.lastFaces = '';
    await ctx.keys.clear();
    await draw(ctx);
  },

  async start(ctx) {
    if (rt) rt.decks.stop();
    const c = cfg(ctx);
    const d = new Decks({ pollMs: pollMs(), slotPollMs: slotPollMs(), retryMs: retryMs() });
    d.limits = c.limits;
    const r: Runtime = (rt = { decks: d, view: 'decks', deckPage: 0, clipPage: 0, armed: null, pending: new Map(), drawTimer: null, lastFaces: '' });
    lastStatus = '';
    await ctx.state.init({ deck: c.decks[0]?.id ?? '' });
    await ctx.strip.set([
      { id: 'decks', label: 'Decks', icon: 'assets/decks.svg' },
      { id: 'clips', label: 'Clips', icon: 'assets/clips.svg' },
      { id: 'alerts', label: 'Alerts', icon: 'assets/alerts.svg' },
      { id: 'setup', label: 'Setup', icon: 'assets/setup.svg' }
    ]);
    d.on('change', (id) => {
      if (rt !== r) return;
      // A deck that started playing used the held options.
      const v = id ? d.view(id) : undefined;
      if (v && playing(v)) r.pending.delete(id);
      soon(ctx);
    });
    d.on('clips', () => {
      if (rt !== r) return;
      for (const id of d.takeChangedClips()) quiet(ctx.ui.send(clipsMessage(id)));
    });
    d.on('event', (e: DeckEvent) => {
      if (rt !== r || e.source === 'control') return;
      if (e.level === 'warning' || e.level === 'critical') quiet(ctx.log(e.level === 'critical' ? 'error' : 'warning', e.message));
    });
    d.setDecks(c.decks.map(toDeck));
    d.start(); // reads only: nothing is sent on start, whatever the reason
    await reportStatus(ctx);
    await draw(ctx);
  },

  stop() {
    if (!rt) return;
    if (rt.drawTimer) clearTimeout(rt.drawTimer);
    disarm();
    rt.decks.stop();
    rt = null;
  },

  async keysOwned(ctx, owned) {
    if (!rt) return;
    if (!owned) disarm();
    rt.lastFaces = '';
    if (owned) await draw(ctx);
  },

  async key(ctx, { index, action }) {
    if (action !== 'down' || !rt) return;
    const L = layout(grid(ctx));
    const di = L.decks.indexOf(index);
    if (di >= 0) {
      const list = decks();
      const { perPage, pages } = paging(list.length, L.decks.length);
      if (di === L.decks.length - 1 && pages > 1) {
        rt.deckPage = (rt.deckPage + 1) % pages;
        return draw(ctx);
      }
      const x = list[Math.min(rt.deckPage, pages - 1) * perPage + di];
      if (x) await selectDeck(ctx, x.id);
      return;
    }
    if (index === L.timeLeft) return setView(ctx, 'decks');
    if (index === L.clip) return setView(ctx, 'clips');
    const ci = L.clips.indexOf(index);
    if (ci >= 0) {
      const d = current(ctx);
      const clips = d ? rt.decks.clips(d.id).clips : [];
      const { pages } = paging(clips.length, L.clips.length);
      if (ci === L.clips.length - 1 && pages > 1) {
        rt.clipPage = (rt.clipPage + 1) % pages;
        return draw(ctx);
      }
    }
    await pressCommand(ctx, index);
  },

  async strip(ctx, id) {
    await setView(ctx, id);
  },

  async client(ctx, { clientId, action }) {
    if (action === 'connect') await hello(ctx, clientId);
  },

  async ui(ctx, { clientId, message: m }) {
    if (!rt || typeof m !== 'object' || m === null) return;
    switch (m.type) {
      case 'hello':
        return hello(ctx, clientId);
      case 'view':
        return setView(ctx, m.view);
      case 'select':
        return selectDeck(ctx, m.deck);
      case 'control': {
        // From a screen that already asked the operator to confirm where it should (a dialog).
        const req = requestOf(m.req);
        if (!req || typeof m.deck !== 'string') return;
        await send(ctx, m.deck, req, m.from === 'web' ? 'the web view' : 'the panel');
        return;
      }
      case 'add':
        return serial(() => addDeck(ctx, m));
      case 'edit':
        return serial(() => editDeck(ctx, m));
      case 'remove':
        return serial(() => removeDeck(ctx, m.id));
      case 'move':
        return serial(() => moveDeck(ctx, m.id, m.by));
      case 'limits':
        return serial(() => setLimits(ctx, m.values));
      case 'allow':
        return serial(() => setAllow(ctx, m.on));
      case 'reconnect':
        rt.decks.reconnect(typeof m.id === 'string' ? m.id : undefined);
        return;
    }
  }
});

async function hello(ctx: C, clientId: string): Promise<void> {
  await draw(ctx, clientId);
  for (const d of decks()) await ctx.ui.send(clipsMessage(d.id), clientId);
}

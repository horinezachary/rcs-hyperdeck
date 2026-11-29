// Every configured deck: one client each, the view the UIs draw, alerts and an event log.
// Reading is all the clients do on their own; `control()` is the only way a command reaches a deck.

import { EventEmitter } from 'node:events';
import { DeckError, HyperDeckClient, type ClientOptions } from './hyperdeck/client.js';
import { cleanValue, DEFAULT_PORT, type Clip } from './hyperdeck/protocol.js';
import { DEFAULT_LIMITS, evaluate, type Limits } from './rules.js';
import { fmtLeft, type Alert, type ControlRequest, type DeckView } from './shared.js';

export interface DeckConfig {
  id: string;
  host: string;
  port: number;
  label?: string;
}

export interface DeckEvent {
  at: number;
  deck: string;
  deckName: string;
  level: 'info' | 'warning' | 'critical';
  message: string;
  source: 'alert' | 'transport' | 'control' | 'connection';
}

export class ControlError extends Error {}

interface Entry {
  cfg: DeckConfig;
  client: HyperDeckClient;
  alerts: Alert[];
  lastStatus: string;
  view: DeckView | null;
}

export interface Decks {
  on(event: 'change', fn: (id: string) => void): this;
  on(event: 'clips', fn: (id: string) => void): this;
  on(event: 'event', fn: (e: DeckEvent) => void): this;
}

const MAX_EVENTS = 200;

/** Record names: letters, digits, spaces and - _ . ( ), at most 64. */
export function cleanClipName(name: unknown): string {
  if (typeof name !== 'string') return '';
  return cleanValue(name)
    .replace(/[^\p{L}\p{N} _\-.()]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
}

export class Decks extends EventEmitter {
  limits: Limits = DEFAULT_LIMITS;
  private entries = new Map<string, Entry>();
  private order: string[] = [];
  private events: DeckEvent[] = [];
  private running = false;

  constructor(private readonly clientOptions: ClientOptions = {}) {
    super();
  }

  start(): void {
    this.running = true;
    for (const e of this.entries.values()) e.client.start();
  }

  stop(): void {
    this.running = false;
    for (const e of this.entries.values()) {
      e.client.removeAllListeners();
      e.client.stop();
    }
  }

  /** Adds, removes and reorders clients to match config. A deck whose address changed gets a new client. */
  setDecks(list: DeckConfig[]): void {
    const keep = new Set(list.map((d) => d.id));
    for (const [id, e] of this.entries) {
      const next = list.find((d) => d.id === id);
      if (!keep.has(id) || !next || next.host !== e.cfg.host || next.port !== e.cfg.port) {
        e.client.removeAllListeners();
        e.client.stop();
        this.entries.delete(id);
      }
    }
    for (const d of list) {
      const e = this.entries.get(d.id);
      if (e) {
        e.cfg = d;
        e.view = null;
        continue;
      }
      const client = new HyperDeckClient(d.host, { ...this.clientOptions, port: d.port || DEFAULT_PORT });
      const entry: Entry = { cfg: d, client, alerts: [], lastStatus: '', view: null };
      this.entries.set(d.id, entry);
      client.on('change', () => this.onChange(entry));
      if (this.running) client.start();
    }
    this.order = list.map((d) => d.id);
    this.emit('change', '');
  }

  reconnect(id?: string): void {
    for (const [k, e] of this.entries) if (!id || k === id) e.client.reconnect();
  }

  views(): DeckView[] {
    return this.order.map((id) => this.view(id)).filter((v): v is DeckView => !!v);
  }

  view(id: string): DeckView | undefined {
    const e = this.entries.get(id);
    if (!e) return undefined;
    if (!e.view) e.view = this.build(e);
    return e.view;
  }

  clips(id: string): { clips: Clip[]; count: number } {
    const c = this.entries.get(id)?.client;
    return { clips: c?.clips ?? [], count: c?.clipCount ?? 0 };
  }

  /** Clip lists that changed since the last call, so the module sends them once. */
  takeChangedClips(): string[] {
    const out: string[] = [];
    for (const [id, e] of this.entries) {
      if (e.client.clipsChanged) {
        e.client.clipsChanged = false;
        out.push(id);
      }
    }
    return out;
  }

  recentEvents(n: number): DeckEvent[] {
    return this.events.slice(-n).reverse();
  }

  private log(e: Entry, level: DeckEvent['level'], message: string, source: DeckEvent['source'], name?: string): void {
    const ev: DeckEvent = { at: Date.now(), deck: e.cfg.id, deckName: name ?? e.view?.name ?? e.cfg.label ?? e.cfg.host, level, message, source };
    this.events.push(ev);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.emit('event', ev);
  }

  private onChange(e: Entry): void {
    const before = e.view;
    e.view = null;
    const v = this.view(e.cfg.id)!;
    // Transport and connection changes for the log.
    if (before && before.connection !== v.connection) {
      if (v.connection === 'connected') this.log(e, 'info', `${v.name}: connected (${v.model || 'HyperDeck'})`, 'connection');
      else if (before.connection === 'connected') this.log(e, 'warning', `${v.name}: lost the connection`, 'connection');
    }
    if (before && before.connection === 'connected' && v.connection === 'connected' && before.status !== v.status) {
      if (v.status === 'record') this.log(e, 'info', `${v.name}: recording${v.clip ? ` ${v.clip.name}` : ''}`, 'transport');
      else if (before.status === 'record') this.log(e, 'info', `${v.name}: recording stopped`, 'transport');
      else if (v.status === 'play') this.log(e, 'info', `${v.name}: playing${v.clip ? ` ${v.clip.name}` : ''}`, 'transport');
      else if (v.status === 'stopped') this.log(e, 'info', `${v.name}: stopped`, 'transport');
    }
    if (e.client.clipsChanged) this.emit('clips', e.cfg.id);
    this.emit('change', e.cfg.id);
  }

  private build(e: Entry): DeckView {
    const c = e.client;
    const t = c.transport;
    const d = c.device;
    const slots = [...c.slots.values()].sort((a, b) => a.id - b.id).map((s) => ({ ...s }));
    const active = slots.find((s) => s.id === t?.slotId);
    const mounted = slots.filter((s) => s.status === 'mounted' && s.recordingTime !== null);
    const name = e.cfg.label || d?.name || d?.model || e.cfg.host;
    const base: Omit<DeckView, 'alerts' | 'severity'> = {
      id: e.cfg.id,
      host: e.cfg.host,
      port: e.cfg.port,
      name,
      connection: c.connection === 'connected' && !c.ready ? 'connecting' : c.connection,
      statusText: c.statusText,
      lastError: c.connection === 'connected' ? '' : c.lastError,
      lastSeen: c.lastSeen,
      model: d?.model ?? '',
      deckName: d?.name ?? '',
      protocolVersion: d?.protocolVersion ?? '',
      softwareVersion: d?.softwareVersion ?? '',
      slotCount: d?.slotCount ?? 0,
      remote: c.remote ? c.remote.enabled : null,
      status: t?.status ?? '',
      speed: t?.speed ?? 0,
      slotId: t?.slotId ?? null,
      clipId: t?.clipId ?? null,
      loop: t?.loop ?? false,
      singleClip: t?.singleClip ?? false,
      timecode: t?.timecode ?? '',
      displayTimecode: t?.displayTimecode ?? '',
      videoFormat: t?.videoFormat || active?.videoFormat || '',
      inputVideoFormat: t?.inputVideoFormat ?? null,
      videoInput: c.configuration['video input'] ?? '',
      fileFormat: c.configuration['file format'] ?? '',
      slots,
      clipCount: c.clipCount,
      clip: c.clips.find((x) => x.id === t?.clipId) ?? null,
      timeLeft: active?.status === 'mounted' ? (active.recordingTime ?? null) : null,
      totalTimeLeft: mounted.length ? mounted.reduce((n, s) => n + (s.recordingTime ?? 0), 0) : null
    };
    const prev = e.alerts;
    const { alerts, severity } = evaluate(base, this.limits, prev, Date.now());
    const was = new Map(prev.map((a) => [a.key, a]));
    for (const a of alerts) {
      const old = was.get(a.key);
      if (!old || old.severity !== a.severity) this.log(e, a.severity, a.message, 'alert', name);
    }
    const now = new Set(alerts.map((a) => a.key));
    for (const a of prev) if (!now.has(a.key)) this.log(e, 'info', `Cleared: ${a.message}`, 'alert', name);
    e.alerts = alerts;
    return { ...base, alerts, severity };
  }

  /** Re-applies the limits to every deck (after Setup changes them). */
  refresh(): void {
    for (const e of this.entries.values()) e.view = null;
    this.emit('change', '');
  }

  /** Sends one operator command. Resolves once the deck said yes; throws ControlError in words if not. */
  async control(id: string, req: ControlRequest): Promise<void> {
    const e = this.entries.get(id);
    if (!e) throw new ControlError('That deck is not in Setup');
    const v = this.view(id)!;
    if (v.connection !== 'connected') throw new ControlError(`${v.name} is not connected`);
    const c = e.client;
    try {
      switch (req.action) {
        case 'play':
          await c.command('play', { loop: req.loop ?? v.loop, 'single clip': req.single ?? v.singleClip });
          break;
        case 'stop':
          await c.command('stop');
          break;
        case 'record': {
          const name = cleanClipName(req.name);
          await c.command('record', name ? { name } : {});
          break;
        }
        case 'goto':
          await c.command('goto', { 'clip id': req.clip });
          break;
        case 'step':
          await c.command('goto', { 'clip id': req.by > 0 ? '+1' : '-1' });
          break;
        case 'loop':
        case 'single': {
          // These are options of play: the deck takes them with a play command, so this only goes out while
          // it plays (the module holds them for the next PLAY otherwise).
          const loop = req.action === 'loop' ? req.value : v.loop;
          const single = req.action === 'single' ? req.value : v.singleClip;
          await c.command('play', { ...(v.speed && v.speed !== 100 ? { speed: v.speed } : {}), loop, 'single clip': single });
          break;
        }
        case 'slot':
          await c.command('slot select', { 'slot id': req.slot });
          break;
      }
    } catch (err) {
      const why = err instanceof DeckError ? err.message : (err as Error).message;
      this.log(e, 'warning', `${v.name}: ${describe(req)} refused: ${why}`, 'control');
      throw new ControlError(`${v.name}: ${why}`);
    }
    this.log(e, 'info', `${v.name}: ${describe(req)}`, 'control');
  }
}

export function describe(req: ControlRequest): string {
  switch (req.action) {
    case 'play':
      return 'play';
    case 'stop':
      return 'stop';
    case 'record':
      return req.name ? `record "${cleanClipName(req.name)}"` : 'record';
    case 'goto':
      return `cue clip ${req.clip}`;
    case 'step':
      return req.by > 0 ? 'next clip' : 'previous clip';
    case 'loop':
      return `loop ${req.value ? 'on' : 'off'}`;
    case 'single':
      return `single clip ${req.value ? 'on' : 'off'}`;
    case 'slot':
      return `select slot ${req.slot}`;
  }
}

export { fmtLeft };

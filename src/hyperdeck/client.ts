// A connection to one HyperDeck. It keeps itself connected and mirrors what the deck reports.
//
// Connecting only reads: the deck sends "500 connection info" by itself, then the client asks device info,
// remote, configuration, slot info, transport info and the clip list, and turns on `notify` so the deck
// pushes transport, slot, remote and configuration changes to this connection. While connected it asks
// transport info every second (timecode does not come by itself) and slot info every few seconds
// (recording time left). None of these change anything on the deck.
//
// Commands (play, stop, record, goto, slot select) go out only through `command()`, which the module calls
// on an operator action. What the panel shows is always what the deck reports afterwards, never our guess.
//
// Decks from before 2023 take one controller at a time and answer a second one with "120 connection
// rejected". The client then stops and waits for `reconnect()`: retrying would either keep failing or, the
// moment the other controller (often an ATEM switcher) drops for a second, take the deck from it.

import { EventEmitter } from 'node:events';
import net from 'node:net';
import {
  applySlot,
  applyTransport,
  DEFAULT_PORT,
  emptyTransport,
  errorText,
  formatCommand,
  isAsync,
  isError,
  parseClips,
  parseDevice,
  ResponseReader,
  type Clip,
  type DeviceInfo,
  type Response,
  type Slot,
  type Transport
} from './protocol.js';

export type Connection = 'connected' | 'connecting' | 'disconnected' | 'busy';

export interface ClientOptions {
  port?: number;
  /** First retry delay; doubles up to retryMaxMs. */
  retryMs?: number;
  retryMaxMs?: number;
  /** How often transport info is asked (timecode). */
  pollMs?: number;
  /** How often slot info and remote are asked (recording time left). */
  slotPollMs?: number;
  /** How often the clip list is read again, on top of the changes that trigger it. */
  clipsPollMs?: number;
  /** How long to wait for an answer. */
  replyMs?: number;
}

export class DeckError extends Error {
  constructor(
    message: string,
    readonly code?: number
  ) {
    super(message);
  }
}

interface Pending {
  line: string;
  resolve(r: Response): void;
  reject(e: Error): void;
  timer: NodeJS.Timeout | null;
}

export interface HyperDeckClient {
  on(event: 'change', fn: () => void): this;
  on(event: 'status', fn: (connection: Connection, text: string) => void): this;
}

/** How many clips are kept per deck. Long lists are cut, and the UI says so. */
export const MAX_CLIPS = 300;

export class HyperDeckClient extends EventEmitter {
  connection: Connection = 'disconnected';
  statusText = '';
  lastError = '';
  /** Last time the deck answered anything. */
  lastSeen = 0;
  /** True once the first full read is in. */
  ready = false;
  device: DeviceInfo | null = null;
  remote: { enabled: boolean; override: boolean } | null = null;
  transport: Transport | null = null;
  slots = new Map<number, Slot>();
  clips: Clip[] = [];
  clipCount = 0;
  configuration: Record<string, string> = {};

  private socket: net.Socket | null = null;
  private reader = new ResponseReader();
  private queue: Pending[] = [];
  private retryTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private slotTimer: NodeJS.Timeout | null = null;
  private clipsTimer: NodeJS.Timeout | null = null;
  private helloTimer: NodeJS.Timeout | null = null;
  private retryDelay: number;
  private stopped = true;
  private clipsWanted = false;
  private readingClips = false;
  readonly port: number;
  private readonly o: Required<Omit<ClientOptions, 'port'>>;

  constructor(
    readonly host: string,
    opts: ClientOptions = {}
  ) {
    super();
    this.port = opts.port ?? DEFAULT_PORT;
    this.o = {
      retryMs: opts.retryMs ?? 2000,
      retryMaxMs: opts.retryMaxMs ?? 30_000,
      pollMs: opts.pollMs ?? 1000,
      slotPollMs: opts.slotPollMs ?? 5000,
      clipsPollMs: opts.clipsPollMs ?? 30_000,
      replyMs: opts.replyMs ?? 3000
    };
    this.retryDelay = this.o.retryMs;
  }

  get address(): string {
    return this.port === DEFAULT_PORT ? this.host : `${this.host}:${this.port}`;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.teardown(new DeckError('Disconnected'));
    this.setStatus('disconnected', 'Stopped');
  }

  /** Connects again now: after "another controller is connected", or to skip the retry wait. */
  reconnect(): void {
    if (this.stopped) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retryDelay = this.o.retryMs;
    if (this.socket && this.ready) return;
    this.teardown(new DeckError('Reconnecting'));
    this.connect();
  }

  /**
   * Sends one command and resolves with the deck's answer. Errors (1xx) reject with the deck's reason in
   * words. The module calls this only for an operator's action.
   */
  async command(name: string, params: Record<string, string | number | boolean> = {}): Promise<Response> {
    if (!this.socket || !this.ready) throw new DeckError(this.connection === 'busy' ? 'Another controller is connected to the deck' : 'Not connected to the deck');
    const r = await this.send(name, params);
    // Read back at once, so the keys show the deck's answer without waiting for the next poll.
    this.pollTransport();
    return r;
  }

  private send(name: string, params: Record<string, string | number | boolean> = {}): Promise<Response> {
    const socket = this.socket;
    if (!socket) return Promise.reject(new DeckError('Not connected to the deck'));
    return new Promise<Response>((resolve, reject) => {
      const p: Pending = { line: formatCommand(name, params), resolve, reject, timer: null };
      this.queue.push(p);
      if (this.queue.length === 1) this.writeHead();
    });
  }

  /** The deck answers in order, so one command is on the wire at a time. */
  private writeHead(): void {
    const p = this.queue[0];
    const socket = this.socket;
    if (!p || !socket) return;
    p.timer = setTimeout(() => {
      // A deck that stops answering is gone; reconnect rather than guess what it did.
      this.lastError = 'no answer';
      socket.destroy();
    }, this.o.replyMs);
    socket.write(p.line);
  }

  private connect(): void {
    this.ready = false;
    this.reader = new ResponseReader();
    this.setStatus('connecting', `Connecting to ${this.address}`);
    const socket = net.createConnection({ host: this.host, port: this.port });
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.setNoDelay(true);
    socket.setTimeout(this.o.replyMs * 2, () => {
      if (!this.ready) {
        this.lastError = 'no answer';
        socket.destroy();
      }
    });
    socket.on('connect', () => {
      this.setStatus('connecting', `Reading ${this.address}`);
      // Every deck greets with 500 connection info. Some older firmware is slow to, so ask anyway after a while.
      this.helloTimer = setTimeout(() => this.readAll(socket), 1500);
    });
    socket.on('data', (chunk: string) => {
      let list: Response[];
      try {
        list = this.reader.push(chunk);
      } catch (e) {
        this.lastError = (e as Error).message;
        socket.destroy();
        return;
      }
      this.lastSeen = Date.now();
      for (const r of list) this.onResponse(socket, r);
    });
    socket.on('error', (e) => {
      this.lastError = e.message;
    });
    socket.on('close', () => {
      if (this.socket !== socket) return;
      const busy = this.connection === 'busy';
      this.teardown(new DeckError('Lost the connection to the deck'));
      if (this.stopped) return;
      if (busy) return; // stays 'busy' until reconnect()
      this.setStatus('disconnected', `${this.address}: ${friendly(this.lastError)} · retrying`);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        if (!this.stopped) this.connect();
      }, this.retryDelay);
      this.retryDelay = Math.min(this.retryDelay * 2, this.o.retryMaxMs);
    });
  }

  private teardown(reason: Error): void {
    for (const t of [this.pollTimer, this.slotTimer, this.clipsTimer, this.helloTimer]) if (t) clearTimeout(t);
    this.pollTimer = this.slotTimer = this.clipsTimer = this.helloTimer = null;
    for (const p of this.queue.splice(0)) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(reason);
    }
    const s = this.socket;
    this.socket = null;
    s?.destroy();
    this.readingClips = false;
    if (this.ready) {
      this.ready = false;
      this.emit('change');
    }
  }

  private onResponse(socket: net.Socket, r: Response): void {
    if (r.code === 120) {
      // One controller at a time on this deck, and it is not us. Stop; reconnect() tries again.
      this.lastError = 'another controller is connected';
      this.setStatus('busy', `${this.address}: another controller is connected (an ATEM, Companion or another unit)`);
      socket.destroy();
      return;
    }
    if (isAsync(r.code)) {
      this.onAsync(socket, r);
      return;
    }
    const p = this.queue.shift();
    if (!p) return;
    if (p.timer) clearTimeout(p.timer);
    if (isError(r.code)) p.reject(new DeckError(errorText(r.code, r.text), r.code));
    else p.resolve(r);
    this.writeHead();
  }

  private onAsync(socket: net.Socket, r: Response): void {
    switch (r.code) {
      case 500:
        if (this.helloTimer) clearTimeout(this.helloTimer);
        this.helloTimer = null;
        this.readAll(socket);
        return;
      case 502:
        this.onSlot(r.params);
        return;
      case 508:
        this.onTransport(r.params);
        return;
      case 510:
        this.remote = { enabled: r.params.enabled === 'true', override: r.params.override === 'true' };
        this.changed();
        return;
      case 511:
        this.configuration = { ...this.configuration, ...r.params };
        this.changed();
        return;
    }
  }

  private onTransport(p: Record<string, string>): void {
    const before = this.transport ?? emptyTransport();
    this.transport = applyTransport(before, p);
    // A recording that starts or ends, or another slot, means another clip list.
    if ((before.status === 'record') !== (this.transport.status === 'record') || before.slotId !== this.transport.slotId) this.wantClips();
    this.changed();
  }

  private onSlot(p: Record<string, string>): void {
    const sid = Number(p['slot id']);
    const before = this.slots.get(sid)?.status;
    const s = applySlot(this.slots, p);
    if (s && before !== undefined && before !== s.status) this.wantClips();
    this.changed();
  }

  /** The first full read after connecting. Reads only. */
  private async readAll(socket: net.Socket): Promise<void> {
    if (this.socket !== socket || this.ready || this.helloStarted.has(socket)) return;
    this.helloStarted.add(socket);
    try {
      this.device = parseDevice((await this.send('device info')).params);
      this.remote = await this.send('remote').then(
        (r) => ({ enabled: r.params.enabled === 'true', override: r.params.override === 'true' }),
        () => null
      );
      this.configuration = await this.send('configuration').then(
        (r) => r.params,
        () => ({})
      );
      this.slots = new Map();
      for (let i = 1; i <= Math.max(1, this.device.slotCount); i++) {
        await this.send('slot info', { 'slot id': i }).then(
          (r) => applySlot(this.slots, r.params),
          () => null
        );
      }
      this.transport = applyTransport(emptyTransport(), (await this.send('transport info')).params);
      await this.readClips();
      // Ask the deck to push changes to this connection. It changes nothing on the deck itself.
      await this.send('notify', { transport: true, slot: true, remote: true, configuration: true }).catch(() => {});
    } catch (e) {
      if (this.socket === socket) {
        this.lastError = (e as Error).message;
        socket.destroy();
      }
      return;
    }
    if (this.socket !== socket) return;
    this.ready = true;
    this.retryDelay = this.o.retryMs;
    this.setStatus('connected', this.describe());
    this.emit('change');
    this.schedule();
  }
  private helloStarted = new WeakSet<net.Socket>();

  private schedule(): void {
    this.pollTimer = setTimeout(() => this.pollTransport(), this.o.pollMs);
    this.slotTimer = setTimeout(() => this.pollSlots(), this.o.slotPollMs);
    this.clipsTimer = setTimeout(() => this.pollClips(), this.o.clipsPollMs);
  }

  private pollTransport(): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    if (!this.socket || !this.ready) return;
    this.send('transport info')
      .then((r) => this.onTransport(r.params))
      .catch(() => {})
      .finally(() => {
        if (this.socket && this.ready && !this.pollTimer) this.pollTimer = setTimeout(() => this.pollTransport(), this.o.pollMs);
      });
  }

  private async pollSlots(): Promise<void> {
    this.slotTimer = null;
    if (!this.socket || !this.ready) return;
    const n = Math.max(1, this.device?.slotCount ?? 1);
    for (let i = 1; i <= n; i++) {
      await this.send('slot info', { 'slot id': i }).then(
        (r) => this.onSlot(r.params),
        () => {}
      );
    }
    await this.send('remote').then(
      (r) => {
        const next = { enabled: r.params.enabled === 'true', override: r.params.override === 'true' };
        if (next.enabled !== this.remote?.enabled || next.override !== this.remote?.override) {
          this.remote = next;
          this.changed();
        }
      },
      () => {}
    );
    if (this.socket && this.ready) this.slotTimer = setTimeout(() => this.pollSlots(), this.o.slotPollMs);
  }

  private pollClips(): void {
    this.clipsTimer = null;
    this.wantClips();
    if (this.socket && this.ready) this.clipsTimer = setTimeout(() => this.pollClips(), this.o.clipsPollMs);
  }

  private wantClips(): void {
    if (!this.ready || this.readingClips) {
      this.clipsWanted = true;
      return;
    }
    this.readClips()
      .then(() => this.changed())
      .catch(() => {});
  }

  private async readClips(): Promise<void> {
    this.readingClips = true;
    this.clipsWanted = false;
    try {
      const r = await this.send('clips get');
      const all = parseClips(r.params);
      const count = Number(r.params['clip count']);
      this.clipCount = Number.isInteger(count) && count >= 0 ? count : all.length;
      const next = all.slice(0, MAX_CLIPS);
      if (JSON.stringify(next) !== JSON.stringify(this.clips)) this.clipsChanged = true;
      this.clips = next;
    } catch (e) {
      // 107 "timeline empty" on some models when there are no clips.
      if (e instanceof DeckError && e.code === 107) {
        if (this.clips.length) this.clipsChanged = true;
        this.clips = [];
        this.clipCount = 0;
      } else throw e;
    } finally {
      this.readingClips = false;
    }
    if (this.clipsWanted && this.ready) this.wantClips();
  }
  /** Set when the clip list changed since the module last looked (it sends clips on their own). */
  clipsChanged = true;

  private describe(): string {
    const d = this.device;
    return `${d?.name || d?.model || 'HyperDeck'} · ${this.address}`;
  }

  private changed(): void {
    if (this.ready) this.emit('change');
  }

  private setStatus(connection: Connection, text: string): void {
    if (connection === this.connection && text === this.statusText) return;
    this.connection = connection;
    this.statusText = text;
    this.emit('status', connection, text);
    this.emit('change');
  }
}

function friendly(message: string): string {
  if (/ECONNREFUSED/.test(message)) return 'refused';
  if (/EHOSTUNREACH|ENETUNREACH/.test(message)) return 'unreachable';
  if (/ETIMEDOUT|no answer/.test(message)) return 'no answer';
  if (/ENOTFOUND|EAI_AGAIN/.test(message)) return 'address not found';
  return 'connection lost';
}

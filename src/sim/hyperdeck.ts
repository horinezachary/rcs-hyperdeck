// A pretend HyperDeck for development and tests: speaks the HyperDeck Ethernet Protocol on TCP, with
// two slots, a clip list, running timecode while it plays or records and recording time that falls while
// it records. It answers like the real deck (200 ok, 1xx errors, info blocks) and pushes 502/508/510
// changes to clients that asked with `notify`. Run it with `npm run sim` (see sim-cli.ts).
//
// It keeps every command it was sent (`received`), so tests can prove that start, restore and reconnect
// only read.

import net from 'node:net';
import { formatFps, parseCommand } from '../hyperdeck/protocol.js';

export interface SimClip {
  name: string;
  /** Length in frames. */
  frames: number;
}

export interface SimSlot {
  status: 'empty' | 'mounted' | 'error' | 'mounting';
  volumeName: string;
  /** Seconds of recording left. */
  recordingTime: number;
  clips: SimClip[];
}

export interface HyperDeckSimOptions {
  model?: string;
  name?: string;
  protocolVersion?: string;
  videoFormat?: string;
  slots?: SimSlot[];
  /** Like decks before 2023: a second controller gets "120 connection rejected". */
  singleClient?: boolean;
  /** Remote control turned off on the deck: transport commands answer 111. */
  remoteEnabled?: boolean;
  /** No signal at the input: "input video format: none", and record answers 110. */
  noInput?: boolean;
  /** How many seconds of recording time one real second uses (to watch time left fall in a demo). */
  timeScale?: number;
  /** Stop answering (to test timeouts). */
  silent?: boolean;
}

/** Commands that only read: everything else changes the deck. */
export const READS = new Set(['device info', 'transport info', 'slot info', 'clips get', 'clips count', 'remote', 'configuration', 'notify', 'ping', 'help', 'commands', 'uptime', 'disk list']);

interface Client {
  socket: net.Socket;
  notify: Set<string>;
}

export function defaultSlots(): SimSlot[] {
  return [
    {
      status: 'mounted',
      volumeName: 'SHOW-A',
      recordingTime: 2 * 3600 + 14 * 60,
      clips: [
        { name: 'Walk-in loop.mov', frames: 25 * 90 },
        { name: 'Opener.mov', frames: 25 * 62 },
        { name: 'Sponsor reel.mov', frames: 25 * 45 },
        { name: 'Award stings.mov', frames: 25 * 20 },
        { name: 'Walk-out.mov', frames: 25 * 120 }
      ]
    },
    { status: 'mounted', volumeName: 'BACKUP', recordingTime: 5 * 3600 + 2 * 60, clips: [{ name: 'Rehearsal 2026-11-27.mov', frames: 25 * 1800 }] }
  ];
}

export class HyperDeckSimulator {
  model: string;
  name: string;
  protocolVersion: string;
  videoFormat: string;
  slots: SimSlot[];
  singleClient: boolean;
  remoteEnabled: boolean;
  noInput: boolean;
  timeScale: number;
  silent: boolean;
  /** Every command clients sent, in order: proves what did (and did not) go to the deck. */
  readonly received: { name: string; params: Record<string, string> }[] = [];

  status: 'stopped' | 'play' | 'record' | 'preview' = 'stopped';
  speed = 0;
  activeSlot = 1;
  /** 1-based clip on the active slot's timeline, null with no clips. */
  clipId: number | null = 1;
  /** Frame within the current clip. */
  frame = 0;
  loop = false;
  singleClip = false;

  private readonly server: net.Server;
  private readonly clients = new Set<Client>();
  private tick: NodeJS.Timeout | null = null;
  private lastTick = 0;
  private recordFrames = 0;
  private recordSeconds = 0;

  constructor(o: HyperDeckSimOptions = {}) {
    this.model = o.model ?? 'HyperDeck Studio HD Plus';
    this.name = o.name ?? 'Playback A';
    this.protocolVersion = o.protocolVersion ?? '1.11';
    this.videoFormat = o.videoFormat ?? '1080p25';
    this.slots = o.slots ?? defaultSlots();
    this.singleClient = o.singleClient ?? false;
    this.remoteEnabled = o.remoteEnabled ?? true;
    this.noInput = o.noInput ?? false;
    this.timeScale = o.timeScale ?? 1;
    this.silent = o.silent ?? false;
    if (!this.slot?.clips.length) this.clipId = null;
    this.server = net.createServer((s) => this.accept(s));
  }

  listen(port = 9993, host = '127.0.0.1'): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => resolve((this.server.address() as net.AddressInfo).port));
    });
  }

  async close(): Promise<void> {
    if (this.tick) clearInterval(this.tick);
    this.tick = null;
    for (const c of this.clients) c.socket.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  get clientCount(): number {
    return this.clients.size;
  }

  /** Commands other than reads. */
  get commands(): { name: string; params: Record<string, string> }[] {
    return this.received.filter((c) => !READS.has(c.name));
  }

  dropClients(): void {
    for (const c of this.clients) c.socket.destroy();
  }

  get fps(): number {
    return formatFps(this.videoFormat) ?? 25;
  }

  get slot(): SimSlot | undefined {
    return this.slots[this.activeSlot - 1];
  }

  // ---- changes made at the deck itself (front panel, another controller), for tests and the CLI --------

  setSlot(index: number, changes: Partial<SimSlot>): void {
    const s = this.slots[index - 1];
    if (!s) return;
    Object.assign(s, changes);
    if (index === this.activeSlot && this.status === 'record' && s.status !== 'mounted') this.setStatus('stopped');
    this.pushSlot(index);
  }

  setRemote(enabled: boolean): void {
    this.remoteEnabled = enabled;
    this.push('remote', `510 remote info:\r\nenabled: ${enabled}\r\noverride: false\r\n\r\n`);
  }

  setNoInput(on: boolean): void {
    this.noInput = on;
    this.pushTransport({ 'input video format': on ? 'none' : this.videoFormat });
  }

  /** Plays from the front panel. */
  playFromPanel(): void {
    this.speed = 100;
    this.setStatus('play');
  }

  // ---- the protocol ------------------------------------------------------------------------------------

  /** Every connection a client opened, refused ones included. */
  connections = 0;

  private accept(socket: net.Socket): void {
    this.connections++;
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    if (this.singleClient && this.clients.size > 0) {
      socket.end('120 connection rejected\r\n');
      return;
    }
    const c: Client = { socket, notify: new Set() };
    this.clients.add(c);
    socket.on('close', () => this.clients.delete(c));
    socket.write(`500 connection info:\r\nprotocol version: ${this.protocolVersion}\r\nmodel: ${this.model}\r\n\r\n`);
    let buffer = '';
    let block: string[] | null = null;
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        if (block) {
          if (line.trim() === '') {
            this.onCommand(c, block);
            block = null;
          } else block.push(line);
        } else if (line.trim() === '') continue;
        else if (/:\s*$/.test(line)) block = [line];
        else this.onCommand(c, [line]);
      }
    });
  }

  private onCommand(c: Client, lines: string[]): void {
    const cmd = parseCommand(lines);
    this.received.push(cmd);
    if (this.silent) return;
    const reply = (text: string): void => void c.socket.write(text);
    const ok = (): void => reply('200 ok\r\n');
    const err = (code: number, text: string): void => reply(`${code} ${text}\r\n`);
    const block = (code: number, name: string, fields: [string, string | number | boolean][]) => reply(`${code} ${name}:\r\n${fields.map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
    const p = cmd.params;
    const remoteOnly = () => {
      if (this.remoteEnabled) return false;
      err(111, 'remote control disabled');
      return true;
    };

    switch (cmd.name) {
      case 'ping':
        return ok();
      case 'device info':
        return block(204, 'device info', [
          ['protocol version', this.protocolVersion],
          ['model', this.model],
          ['unique id', '7c2e0d0a1b2c'],
          ['slot count', this.slots.length],
          ['software version', '8.1'],
          ['name', this.name]
        ]);
      case 'remote':
        if ('enable' in p) {
          // A real deck takes this; the module never sends it.
          this.setRemote(p.enable === 'true');
          return ok();
        }
        return block(210, 'remote info', [
          ['enabled', this.remoteEnabled],
          ['override', false]
        ]);
      case 'configuration':
        if (Object.keys(p).length) {
          if (!remoteOnly()) ok();
          return;
        }
        return block(211, 'configuration', [
          ['audio input', 'embedded'],
          ['video input', 'SDI'],
          ['file format', 'QuickTimeProResHQ']
        ]);
      case 'notify':
        if (!Object.keys(p).length) {
          return block(209, 'notify', ['transport', 'slot', 'remote', 'configuration'].map((k) => [k, c.notify.has(k)]));
        }
        for (const [k, v] of Object.entries(p)) {
          if (v === 'true') c.notify.add(k);
          else c.notify.delete(k);
        }
        return ok();
      case 'slot info': {
        const sid = 'slot id' in p ? Number(p['slot id']) : this.activeSlot;
        const s = this.slots[sid - 1];
        if (!s) return err(109, 'out of range');
        return block(202, 'slot info', this.slotFields(sid));
      }
      case 'transport info':
        return block(208, 'transport info', this.transportFields());
      case 'clips get': {
        const clips = this.slot?.clips ?? [];
        let start = 0;
        return block(205, 'clips info', [
          ['clip count', clips.length],
          ...clips.map((cl, i): [string, string] => {
            const r: [string, string] = [String(i + 1), `${cl.name} ${this.tc(start)} ${this.tc(cl.frames)}`];
            start += cl.frames;
            return r;
          })
        ]);
      }
      case 'clips count':
        return block(214, 'clips count', [['clip count', this.slot?.clips.length ?? 0]]);
      case 'play': {
        if (remoteOnly()) return;
        if (this.status === 'record') return err(150, 'invalid state');
        if (!this.slot || this.slot.status !== 'mounted') return err(105, 'no disk');
        if (!this.slot.clips.length) return err(107, 'timeline empty');
        if ('loop' in p) this.loop = p.loop === 'true';
        if ('single clip' in p) this.singleClip = p['single clip'] === 'true';
        const speed = 'speed' in p ? Number(p.speed) : 100;
        if (!Number.isFinite(speed) || speed < -5000 || speed > 5000) return err(102, 'invalid value');
        ok();
        this.speed = speed;
        this.setStatus('play');
        return;
      }
      case 'stop':
        if (remoteOnly()) return;
        ok();
        if (this.status !== 'stopped') this.setStatus('stopped');
        return;
      case 'record': {
        if (remoteOnly()) return;
        const s = this.slot;
        if (!s || s.status !== 'mounted') return err(105, 'no disk');
        if (s.recordingTime <= 0) return err(104, 'disk full');
        if (this.noInput) return err(110, 'no input');
        if (this.status === 'record') return ok();
        ok();
        const name = (p.name ?? '').trim() || `Clip ${String(s.clips.length + 1).padStart(4, '0')}`;
        s.clips.push({ name: /\.mov$/i.test(name) ? name : `${name}.mov`, frames: 1 });
        this.clipId = s.clips.length;
        this.frame = 0;
        this.setStatus('record');
        return;
      }
      case 'goto': {
        if (remoteOnly()) return;
        if (this.status === 'record') return err(150, 'invalid state');
        const clips = this.slot?.clips ?? [];
        if (!clips.length) return err(107, 'timeline empty');
        const v = p['clip id'];
        if (v === undefined) return err(101, 'unsupported parameter');
        let target: number;
        if (v === 'start' || v === 'end') target = this.clipId ?? 1;
        else if (/^[+-]\d+$/.test(v)) target = (this.clipId ?? 1) + Number(v);
        else target = Number(v);
        if (!Number.isInteger(target)) return err(102, 'invalid value');
        target = Math.min(clips.length, Math.max(1, target));
        ok();
        this.clipId = target;
        this.frame = v === 'end' ? clips[target - 1]!.frames - 1 : 0;
        this.pushTransport({ 'clip id': target, 'display timecode': this.displayTc(), timecode: this.displayTc() });
        return;
      }
      case 'slot select': {
        if (remoteOnly()) return;
        if (this.status === 'record') return err(150, 'invalid state');
        const sid = Number(p['slot id']);
        const s = this.slots[sid - 1];
        if (!s) return err(109, 'out of range');
        if (s.status !== 'mounted') return err(105, 'no disk');
        ok();
        if (this.status !== 'stopped') this.setStatus('stopped');
        this.activeSlot = sid;
        this.clipId = s.clips.length ? 1 : null;
        this.frame = 0;
        this.pushTransport({ 'slot id': sid, 'clip id': this.clipId ?? 'none', 'display timecode': this.displayTc(), timecode: this.displayTc() });
        return;
      }
      case 'format':
        // Never sent by the module; a real deck asks for a token first.
        return err(103, 'unsupported');
      default:
        return err(100, 'syntax error');
    }
  }

  private tc(frames: number): string {
    const fps = Math.round(this.fps);
    const f = Math.max(0, Math.floor(frames));
    const ff = f % fps;
    const s = Math.floor(f / fps);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}:${pad(ff)}`;
  }

  /** Timeline position: the clips before the current one plus the frame within it. */
  private displayTc(): string {
    const clips = this.slot?.clips ?? [];
    const before = clips.slice(0, (this.clipId ?? 1) - 1).reduce((n, c) => n + c.frames, 0);
    return this.tc(before + this.frame);
  }

  private transportFields(): [string, string | number | boolean][] {
    return [
      ['status', this.status],
      ['speed', this.status === 'play' ? this.speed : 0],
      ['slot id', this.slot ? this.activeSlot : 'none'],
      ['slot name', this.slot ? `slot${this.activeSlot}` : 'none'],
      ['device name', this.slot ? `sd${this.activeSlot}` : 'none'],
      ['clip id', this.clipId ?? 'none'],
      ['single clip', this.singleClip],
      ['display timecode', this.displayTc()],
      ['timecode', this.displayTc()],
      ['video format', this.videoFormat],
      ['loop', this.loop],
      ['timeline', 0],
      ['input video format', this.noInput ? 'none' : this.videoFormat],
      ['dynamic range', 'Rec709']
    ];
  }

  private slotFields(sid: number): [string, string | number | boolean][] {
    const s = this.slots[sid - 1]!;
    const mounted = s.status === 'mounted';
    return [
      ['slot id', sid],
      ['slot name', `slot${sid}`],
      ['device name', `sd${sid}`],
      ['status', s.status],
      ['volume name', mounted ? s.volumeName : ''],
      ['recording time', mounted ? Math.floor(s.recordingTime) : 0],
      ['video format', this.videoFormat],
      ['blocked', false]
    ];
  }

  private push(kind: string, text: string): void {
    for (const c of this.clients) if (c.notify.has(kind)) c.socket.write(text);
  }

  private pushTransport(fields: Record<string, string | number | boolean>): void {
    this.push('transport', `508 transport info:\r\n${Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
  }

  private pushSlot(sid: number): void {
    this.push('slot', `502 slot info:\r\n${this.slotFields(sid).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
  }

  private setStatus(status: 'stopped' | 'play' | 'record' | 'preview'): void {
    this.status = status;
    if (status !== 'play') this.speed = 0;
    this.pushTransport({ status, speed: this.speed, 'clip id': this.clipId ?? 'none', loop: this.loop, 'single clip': this.singleClip });
    if (status === 'play' || status === 'record') {
      this.lastTick = Date.now();
      this.recordFrames = 0;
      this.recordSeconds = 0;
      if (!this.tick) this.tick = setInterval(() => this.advance(), 40);
    } else if (this.tick) {
      clearInterval(this.tick);
      this.tick = null;
    }
  }

  private advance(): void {
    const now = Date.now();
    const dt = (now - this.lastTick) / 1000;
    this.lastTick = now;
    const s = this.slot;
    if (!s) return;
    if (this.status === 'record') {
      const clip = s.clips[s.clips.length - 1];
      this.recordFrames += dt * this.fps;
      if (clip) clip.frames = Math.max(1, Math.floor(this.recordFrames));
      this.frame = clip ? clip.frames - 1 : 0;
      const before = Math.floor(this.recordSeconds);
      this.recordSeconds += dt * this.timeScale;
      s.recordingTime = Math.max(0, s.recordingTime - dt * this.timeScale);
      if (Math.floor(this.recordSeconds) !== before) this.pushSlot(this.activeSlot);
      if (s.recordingTime <= 0) {
        this.setStatus('stopped');
        this.pushSlot(this.activeSlot);
      }
      return;
    }
    if (this.status !== 'play' || this.clipId === null) return;
    this.frame += dt * this.fps * (this.speed / 100);
    let clip = s.clips[this.clipId - 1]!;
    while (this.frame >= clip.frames) {
      if (this.loop && this.singleClip) {
        this.frame -= clip.frames;
      } else if (this.singleClip) {
        this.frame = clip.frames - 1;
        this.setStatus('stopped');
        return;
      } else if (this.clipId < s.clips.length) {
        this.frame -= clip.frames;
        this.clipId++;
        clip = s.clips[this.clipId - 1]!;
        this.pushTransport({ 'clip id': this.clipId });
      } else if (this.loop) {
        this.frame -= clip.frames;
        this.clipId = 1;
        clip = s.clips[0]!;
        this.pushTransport({ 'clip id': 1 });
      } else {
        this.frame = clip.frames - 1;
        this.setStatus('stopped');
        return;
      }
    }
    if (this.frame < 0) this.frame = 0;
  }
}

// The HyperDeck Ethernet Protocol: plain text over TCP 9993, no login.
//
// The deck answers each command in order with one response: a single line ("200 ok", "105 no disk") or a
// block ("208 transport info:" followed by "key: value" lines and a blank line). Codes 100-199 are errors,
// 200-299 answer a command, and 500-599 arrive by themselves: 500 when we connect, and 502/508/510/511 for
// slot, transport, remote and configuration changes once `notify` has asked for them.
//
// Sources: Blackmagic's HyperDeck manual (Developer Information) and the open-source readers of it
// (bitfocus/companion-module-bmd-hyperdeck, nrkno/sofie-hyperdeck-connection). None of this has been
// checked against a real deck yet (see docs/modules/hyperdeck.md in the main repo).

export const DEFAULT_PORT = 9993;

export interface Response {
  code: number;
  /** The text after the code, without a trailing colon: "ok", "transport info", "no disk". */
  text: string;
  /** "key: value" lines of a block, keys lowercased as the deck sends them. */
  params: Record<string, string>;
  /** Lines of a block that are not "key: value" (none in the replies the module reads). */
  extra: string[];
}

export const isError = (code: number) => code >= 100 && code < 200;
export const isAsync = (code: number) => code >= 500 && code < 600;

/**
 * Splits what the deck sends into responses. A line with a code and no trailing colon is a whole
 * response; a line ending in a colon starts a block that runs to the next blank line.
 */
export class ResponseReader {
  private buffer = '';
  private block: string[] | null = null;
  /** A deck that sends a block with no end is broken: give up rather than grow forever. */
  static readonly MAX_BUFFER = 512 * 1024;

  push(chunk: string): Response[] {
    this.buffer += chunk;
    const out: Response[] = [];
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, '');
      this.buffer = this.buffer.slice(nl + 1);
      if (this.block) {
        if (line.trim() === '') {
          const r = parseBlock(this.block);
          this.block = null;
          if (r) out.push(r);
        } else this.block.push(line);
        continue;
      }
      if (line.trim() === '') continue;
      if (/^\d{3} .*:\s*$/.test(line)) this.block = [line];
      else {
        const r = parseBlock([line]);
        if (r) out.push(r);
      }
    }
    const pending = this.buffer.length + (this.block?.reduce((n, l) => n + l.length + 1, 0) ?? 0);
    if (pending > ResponseReader.MAX_BUFFER) throw new Error('reply too long');
    return out;
  }
}

function parseBlock(lines: string[]): Response | null {
  const m = /^(\d{3}) (.*?):?\s*$/.exec(lines[0]!.trim());
  if (!m) return null;
  const params: Record<string, string> = {};
  const extra: string[] = [];
  for (const l of lines.slice(1)) {
    const kv = /^([^:]+?):\s?(.*)$/.exec(l);
    if (kv) params[kv[1]!.trim().toLowerCase()] = kv[2]!.trim();
    else extra.push(l);
  }
  return { code: Number(m[1]), text: m[2]!.trim(), params, extra };
}

/** Values the deck takes on a line: no line breaks, nothing the reader would split on. */
export function cleanValue(v: string): string {
  return v.replace(/[\r\n]+/g, ' ').trim();
}

/** A command as the deck reads it: "name" alone, or a block "name:" + "key: value" lines + a blank line. */
export function formatCommand(name: string, params: Record<string, string | number | boolean> = {}): string {
  const entries = Object.entries(params);
  if (!entries.length) return `${name}\r\n`;
  return `${name}:\r\n${entries.map(([k, v]) => `${k}: ${cleanValue(String(v))}`).join('\r\n')}\r\n\r\n`;
}

/** Reads a command the way the deck does, for the simulator: single line ("goto: clip id: 2") or block. */
export function parseCommand(lines: string[]): { name: string; params: Record<string, string> } {
  const first = lines[0]!.trim();
  const colon = first.indexOf(':');
  if (colon < 0) return { name: first.toLowerCase(), params: {} };
  const name = first.slice(0, colon).trim().toLowerCase();
  const params: Record<string, string> = {};
  const rest = first.slice(colon + 1).trim();
  if (rest) {
    // Single line: "goto: clip id: 2" or "play: speed: 100 loop: true". Keys are known words before a colon.
    const re = /([a-z][a-z ]*?):\s*(.*?)(?=\s+[a-z][a-z ]*?:|$)/g;
    for (const m of rest.matchAll(re)) params[m[1]!.trim()] = m[2]!.trim();
  }
  for (const l of lines.slice(1)) {
    const kv = /^([^:]+?):\s?(.*)$/.exec(l);
    if (kv) params[kv[1]!.trim().toLowerCase()] = kv[2]!.trim();
  }
  return { name, params };
}

// ---- what the deck reports ---------------------------------------------------------------------------

export type TransportStatus = 'preview' | 'stopped' | 'play' | 'forward' | 'rewind' | 'jog' | 'shuttle' | 'record' | string;
export type SlotStatus = 'empty' | 'mounting' | 'error' | 'mounted' | string;

export interface Transport {
  status: TransportStatus;
  speed: number;
  slotId: number | null;
  clipId: number | null;
  singleClip: boolean;
  loop: boolean;
  /** What the deck's own display shows (timeline timecode, or the clip's on some setups). */
  displayTimecode: string;
  timecode: string;
  videoFormat: string;
  /** Newer models only: the format at the input, "none" when there is no signal. */
  inputVideoFormat: string | null;
}

export interface Slot {
  id: number;
  status: SlotStatus;
  volumeName: string;
  /** Recording time left on this disk at the current format, in seconds. */
  recordingTime: number | null;
  videoFormat: string;
}

export interface Clip {
  id: number;
  name: string;
  start: string;
  duration: string;
}

export interface DeviceInfo {
  protocolVersion: string;
  model: string;
  uniqueId: string;
  slotCount: number;
  softwareVersion: string;
  name: string;
}

const id = (v: string | undefined): number | null => {
  if (v === undefined || v === '' || /^none$/i.test(v)) return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
};
const bool = (v: string | undefined) => v === 'true';

export function emptyTransport(): Transport {
  return { status: 'stopped', speed: 0, slotId: null, clipId: null, singleClip: false, loop: false, displayTimecode: '', timecode: '', videoFormat: '', inputVideoFormat: null };
}

/** Applies a transport info block, whole (208) or only the changed fields (508). */
export function applyTransport(t: Transport, p: Record<string, string>): Transport {
  const n: Transport = { ...t };
  if ('status' in p) n.status = p.status!;
  if ('speed' in p) n.speed = Number(p.speed) || 0;
  if ('slot id' in p) n.slotId = id(p['slot id']);
  if ('clip id' in p) n.clipId = id(p['clip id']);
  if ('single clip' in p) n.singleClip = bool(p['single clip']);
  if ('loop' in p) n.loop = bool(p.loop);
  if ('display timecode' in p) n.displayTimecode = p['display timecode']!;
  if ('timecode' in p) n.timecode = p.timecode!;
  if ('video format' in p) n.videoFormat = p['video format']!;
  if ('input video format' in p) n.inputVideoFormat = p['input video format']!;
  return n;
}

/** Applies a slot info block (202, or a 502 with only some fields). Returns null without a slot id. */
export function applySlot(slots: Map<number, Slot>, p: Record<string, string>): Slot | null {
  const sid = id(p['slot id']);
  if (sid === null) return null;
  const s: Slot = { ...(slots.get(sid) ?? { id: sid, status: 'empty', volumeName: '', recordingTime: null, videoFormat: '' }) };
  if ('status' in p) s.status = p.status!;
  if ('volume name' in p) s.volumeName = p['volume name']!;
  if ('recording time' in p) {
    const n = Number(p['recording time']);
    s.recordingTime = Number.isFinite(n) && n >= 0 ? n : null;
  }
  if ('video format' in p) s.videoFormat = p['video format']!;
  slots.set(sid, s);
  return s;
}

export function parseDevice(p: Record<string, string>): DeviceInfo {
  return {
    protocolVersion: p['protocol version'] ?? '',
    model: p.model ?? '',
    uniqueId: p['unique id'] ?? '',
    slotCount: Math.min(8, Math.max(0, Number(p['slot count']) || 0)),
    softwareVersion: p['software version'] ?? '',
    name: p.name ?? ''
  };
}

const TC = /^\d{2}:\d{2}:\d{2}[:;]\d{2}$/;

/**
 * The clip list of `clips get` (205): "clip count: n" then "<id>: <name> <start> <duration>". Names may
 * hold spaces, so the two timecodes are read from the end of the line.
 */
export function parseClips(p: Record<string, string>): Clip[] {
  const clips: Clip[] = [];
  for (const [k, v] of Object.entries(p)) {
    const cid = Number(k);
    if (!Number.isInteger(cid) || cid < 1) continue;
    const parts = v.trim().split(/\s+/);
    if (parts.length >= 3 && TC.test(parts[parts.length - 1]!) && TC.test(parts[parts.length - 2]!)) {
      const duration = parts.pop()!;
      const start = parts.pop()!;
      clips.push({ id: cid, name: parts.join(' '), start, duration });
    } else clips.push({ id: cid, name: v.trim(), start: '', duration: '' });
  }
  return clips.sort((a, b) => a.id - b.id);
}

/** Frames per second of a HyperDeck video format name ("1080p2997" → 29.97, "1080i50" → 25). */
export function formatFps(format: string): number | null {
  if (/^NTSC/i.test(format)) return 29.97;
  if (/^PAL/i.test(format)) return 25;
  const m = /([pi])(\d{2,5})(?:DCI)?$/i.exec(format);
  if (!m) return null;
  const raw = m[2]!;
  let fps = raw.length === 5 ? Number(raw) / 1000 : raw.length >= 4 ? Number(raw) / 100 : Number(raw);
  if (m[1]!.toLowerCase() === 'i') fps /= 2;
  return fps > 0 ? Math.round(fps * 1000) / 1000 : null;
}

/** A friendlier format name: "1080p2997" → "1080p29.97". */
export function formatName(format: string): string {
  if (!format || /^none$/i.test(format)) return format;
  return format.replace(/([pi])(\d{2})(\d{2,3})(DCI)?$/i, (_, s, a, b, dci) => `${s}${a}.${b}${dci ? ' DCI' : ''}`);
}

/** Error codes the deck answers with, in words an operator can act on. */
export const ERRORS: Record<number, string> = {
  100: 'the deck did not understand the command',
  101: 'the deck does not support that option',
  102: 'the deck refused that value',
  103: 'this deck does not support that',
  104: 'the disk is full',
  105: 'there is no disk',
  106: 'disk error',
  107: 'there are no clips',
  108: 'the deck reported an internal error',
  109: 'out of range',
  110: 'there is no video input',
  111: 'remote control is off on the deck',
  112: 'clip not found',
  120: 'another controller is connected',
  150: 'the deck cannot do that right now',
  151: 'the deck cannot record that codec',
  160: 'wrong format',
  161: 'wrong token',
  162: 'format not prepared'
};

export function errorText(code: number, text: string): string {
  return ERRORS[code] ?? (text || `error ${code}`);
}

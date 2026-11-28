// The module against simulated HyperDecks and the SDK's fake controller: the source-of-truth rules (start,
// restore and reconnect only read; commands only on an operator action with Allow controls on, RECORD and
// STOP-while-recording only after a confirmation), alerts, the keys and the UI messages.
import { startTestModule, type TestModule } from '@rcs/module-sdk/testing';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import mod, { KEY, layout, type Config, type State } from '../src/index.js';
import { DEFAULT_LIMITS } from '../src/rules.js';
import { HyperDeckSimulator, type HyperDeckSimOptions } from '../src/sim/hyperdeck.js';

let sim: TestModule<State, Config> | null = null;
const cleanups: (() => Promise<void>)[] = [];

beforeAll(() => {
  process.env.RCS_HYPERDECK_POLL_MS = '100';
  process.env.RCS_HYPERDECK_SLOT_MS = '150';
  process.env.RCS_HYPERDECK_RETRY_MS = '100';
});

afterEach(async () => {
  // The controller refuses longer key and strip labels (protocol limits.ts).
  for (const k of sim?.keys ?? []) {
    expect([...(k?.label ?? '')].length).toBeLessThanOrEqual(10);
    expect([...(k?.sublabel ?? '')].length).toBeLessThanOrEqual(12);
  }
  for (const i of sim?.strip ?? []) expect([...i.label].length).toBeLessThanOrEqual(8);
  await sim?.close();
  sim = null;
  while (cleanups.length) await cleanups.pop()!();
});

const last = () => (sim ? [...sim.uiMessages].reverse().find((m) => m.message?.type === 'snapshot')?.message : null);
const deckView = (name: string) => last().decks.find((d: any) => d.name === name);

async function until(check: () => boolean, ms = 4000, what = ''): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out ${what}: ${JSON.stringify(last()?.decks?.map((d: any) => [d.name, d.connection, d.status, d.lastError]))} ${sim?.errors.map(String)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function hyperdeck(o: HyperDeckSimOptions = {}) {
  const d = new HyperDeckSimulator(o);
  const port = await d.listen(0);
  cleanups.push(() => d.close());
  return { d, port };
}

const entry = (id: string, port: number, label = '') => ({ id, host: '127.0.0.1', port, label });

async function start(decks: Config['decks'], extra: { allow?: boolean; state?: State; reason?: 'boot' | 'restore' | 'user'; deck?: { columns: number; rows: number }; limits?: Config['limits'] } = {}) {
  const config: Config = { decks, limits: extra.limits ?? DEFAULT_LIMITS, allowControls: extra.allow ?? false };
  sim = await startTestModule(mod, { config, state: extra.state, reason: extra.reason, deck: extra.deck });
  await sim.settle();
  await until(() => last()?.decks?.length === decks.length && last().decks.every((d: any) => d.connection === 'connected' && d.status), 4000, 'for the decks');
  await sim.settle();
  return sim;
}

const face = (i: number) => sim!.keys[i];
/** A key press, then time for a command to reach the deck: the fake controller only waits for its own calls. */
const press = async (i: number) => {
  await sim!.press(i);
  await new Promise((r) => setTimeout(r, 60));
  await sim!.settle();
};
const ui = async (m: unknown) => {
  await sim!.sendUi(m);
  await new Promise((r) => setTimeout(r, 60));
  await sim!.settle();
};

describe('the deck is the source of truth', () => {
  it.each(['boot', 'restore', 'user'] as const)('only reads on a %s start, whatever the save says', async (reason) => {
    const { d, port } = await hyperdeck();
    await start([entry('00000001', port)], { allow: true, reason, state: { deck: '00000001' } });
    await new Promise((r) => setTimeout(r, 400));
    expect(d.commands).toEqual([]);
    expect(Object.keys(sim!.state)).toEqual(['deck']);
    expect(JSON.stringify(sim!.config)).not.toMatch(/Playback A|SHOW-A|Walk-in/);
  });

  it('reconnect only reads', async () => {
    const { d, port } = await hyperdeck();
    await start([entry('00000001', port)], { allow: true });
    await sim!.sendUi({ type: 'reconnect' });
    const before = d.connections;
    d.dropClients();
    await until(() => d.connections > before && deckView('Playback A').connection === 'connected', 3000, 'for the reconnect');
    await new Promise((r) => setTimeout(r, 200));
    expect(d.commands).toEqual([]);
  });

  it('shows the deck’s own changes, not the module’s guesses', async () => {
    const { d, port } = await hyperdeck();
    await start([entry('00000001', port)]);
    d.playFromPanel();
    await until(() => deckView('Playback A').status === 'play', 2000, 'for play');
    await sim!.settle();
    expect(face(KEY.decks[0])?.sublabel).toBe('PLAYING');
    expect(d.commands).toEqual([]);
  });
});

describe('reading', () => {
  it('reads the deck, its slots, clips and format', async () => {
    const { port } = await hyperdeck();
    await start([entry('00000001', port)]);
    const v = deckView('Playback A');
    expect(v).toMatchObject({ model: 'HyperDeck Studio HD Plus', status: 'stopped', slotId: 1, clipId: 1, clipCount: 5, videoFormat: '1080p25', remote: true, timeLeft: 8040, totalTimeLeft: 8040 + 18120 });
    expect(v.clip).toMatchObject({ id: 1, name: 'Walk-in loop.mov' });
    expect(last().current).toBe('00000001');
    const clips = [...sim!.uiMessages].reverse().find((m) => m.message?.type === 'clips')?.message;
    expect(clips).toMatchObject({ deck: '00000001', count: 5 });
    expect(clips.clips[1]).toMatchObject({ id: 2, name: 'Opener.mov', duration: '00:01:02:00' });
  });

  it('labels decks from Setup over the deck’s own name', async () => {
    const { port } = await hyperdeck();
    await start([entry('00000001', port, 'ISO 1')]);
    expect(last().decks[0].name).toBe('ISO 1');
    expect(face(KEY.decks[0])?.label).toBe('ISO 1');
  });
});

describe('alerts', () => {
  it('warns about low recording time, and is critical while recording', async () => {
    const { d, port } = await hyperdeck();
    d.slots[0]!.recordingTime = 5 * 60;
    await start([entry('00000001', port)], { allow: true });
    await until(() => last().alerts.some((a: any) => a.rule === 'time'), 2000, 'for the alert');
    expect(last().alerts.find((a: any) => a.rule === 'time')).toMatchObject({ severity: 'warning', message: 'Playback A: 5m of recording time left on the disk' });
    await press(KEY.record);
    await press(KEY.record);
    await until(() => last().alerts.find((a: any) => a.rule === 'time')?.severity === 'critical', 2000, 'for critical');
    expect(face(KEY.timeLeft)?.background).toBeDefined();
  });

  it.each([
    ['a disk error', (d: HyperDeckSimulator) => d.setSlot(2, { status: 'error' }), 'disk', 'critical'],
    ['no disk in the active slot', (d: HyperDeckSimulator) => d.setSlot(1, { status: 'empty' }), 'nodisk', 'warning'],
    ['remote control off', (d: HyperDeckSimulator) => d.setRemote(false), 'remote', 'warning'],
    ['no video input', (d: HyperDeckSimulator) => d.setNoInput(true), 'input', 'warning']
  ] as const)('raises an alert for %s', async (_, change, rule, severity) => {
    const { d, port } = await hyperdeck();
    await start([entry('00000001', port)]);
    change(d);
    await until(() => last().alerts.some((a: any) => a.rule === rule), 2000, `for ${rule}`);
    expect(last().alerts.find((a: any) => a.rule === rule).severity).toBe(severity);
    expect(last().events.some((e: any) => e.source === 'alert' && e.level === severity)).toBe(true);
  });

  it('says when another controller holds the deck, and waits for Reconnect', async () => {
    const { d, port } = await hyperdeck({ singleClient: true });
    const { HyperDeckClient } = await import('../src/hyperdeck/client.js');
    const other = new HyperDeckClient('127.0.0.1', { port });
    other.start();
    cleanups.push(async () => other.stop());
    await until(() => other.ready, 2000, 'for the other controller');
    const config: Config = { decks: [entry('00000001', port)], limits: DEFAULT_LIMITS, allowControls: false };
    sim = await startTestModule(mod, { config });
    await until(() => last()?.decks?.[0]?.connection === 'busy', 3000, 'for busy');
    expect(last().alerts[0]).toMatchObject({ rule: 'busy', severity: 'warning' });
    expect(face(KEY.decks[0])?.sublabel).toBe('IN USE');
    const tries = d.connections;
    await new Promise((r) => setTimeout(r, 400));
    expect(d.connections).toBe(tries);
    other.stop();
    await new Promise((r) => setTimeout(r, 50));
    await sim.sendUi({ type: 'reconnect', id: '00000001' });
    await until(() => last().decks[0].connection === 'connected', 3000, 'for the reconnect');
  });

  it('marks a deck that stops answering', async () => {
    const { d, port } = await hyperdeck();
    await start([entry('00000001', port)]);
    await d.close();
    await until(() => last().alerts.some((a: any) => a.rule === 'reach'), 3000, 'for reach');
    expect(face(KEY.decks[0])?.sublabel).toBe('OFFLINE');
  });
});

describe('controls', () => {
  it('sends nothing with Allow controls off', async () => {
    const { d, port } = await hyperdeck();
    await start([entry('00000001', port)]);
    expect(face(KEY.play)).toMatchObject({ label: 'VIEW ONLY' });
    for (const k of [KEY.play, KEY.stop, KEY.record, KEY.record, KEY.next, KEY.loop, KEY.slot]) await press(k);
    await ui({ type: 'control', deck: '00000001', req: { action: 'play' } });
    await ui({ type: 'control', deck: '00000001', req: { action: 'record' } });
    await sim!.settle();
    expect(d.commands).toEqual([]);
    expect(sim!.notifications.some((n) => /only reads/.test(n.text))).toBe(true);
  });

  it('RECORD arms on the first press and records on the second', async () => {
    const { d, port } = await hyperdeck();
    await start([entry('00000001', port)], { allow: true });
    await press(KEY.record);
    expect(face(KEY.record)?.sublabel).toBe('PRESS AGAIN');
    expect(last().armed).toMatchObject({ action: 'record' });
    expect(d.commands).toEqual([]);
    await press(KEY.record);
    expect(d.commands.map((c) => c.name)).toEqual(['record']);
    await until(() => deckView('Playback A').status === 'record', 2000, 'for record');
    expect(face(KEY.decks[0])).toMatchObject({ background: '#C8281E' });
    expect(face(KEY.decks[0])?.sublabel).toMatch(/^REC /);
  });

  it('RECORD disarms after 3 seconds', async () => {
    const { d, port } = await hyperdeck();
    await start([entry('00000001', port)], { allow: true });
    await press(KEY.record);
    await new Promise((r) => setTimeout(r, 3200));
    await sim!.settle();
    expect(last().armed).toBeNull();
    await press(KEY.record);
    expect(d.commands).toEqual([]);
  }, 10_000);

  it('STOP arms while recording and acts on one press otherwise', async () => {
    const { d, port } = await hyperdeck();
    await start([entry('00000001', port)], { allow: true });
    await press(KEY.play);
    expect(d.commands.map((c) => c.name)).toEqual(['play']);
    await until(() => deckView('Playback A').status === 'play', 2000, 'for play');
    await press(KEY.stop);
    expect(d.commands.map((c) => c.name)).toEqual(['play', 'stop']);
    await until(() => deckView('Playback A').status === 'stopped', 2000, 'for stop');
    await press(KEY.record);
    await press(KEY.record);
    await until(() => deckView('Playback A').status === 'record', 2000, 'for record');
    await press(KEY.stop);
    expect(face(KEY.stop)?.sublabel).toBe('PRESS AGAIN');
    expect(d.commands.map((c) => c.name)).toEqual(['play', 'stop', 'record']);
    await press(KEY.stop);
    expect(d.commands.map((c) => c.name)).toEqual(['play', 'stop', 'record', 'stop']);
  });

  it('cues clips, changes slot and holds loop for the next PLAY', async () => {
    const { d, port } = await hyperdeck();
    await start([entry('00000001', port)], { allow: true });
    await press(KEY.next);
    await until(() => deckView('Playback A').clipId === 2, 2000, 'for clip 2');
    await press(KEY.loop);
    // Stopped: loop waits for PLAY, nothing is sent.
    expect(d.commands.map((c) => c.name)).toEqual(['goto']);
    expect(face(KEY.loop)?.sublabel).toBe('ON · NEXT');
    await press(KEY.play);
    expect(d.commands[1]).toEqual({ name: 'play', params: { loop: 'true', 'single clip': 'false' } });
    await until(() => deckView('Playback A').loop === true && deckView('Playback A').status === 'play', 2000, 'for loop');
    // Playing: single clip goes out at once, keeping play going.
    await press(KEY.single);
    expect(d.commands[2]).toEqual({ name: 'play', params: { loop: 'true', 'single clip': 'true' } });
    await press(KEY.stop);
    await until(() => deckView('Playback A').status === 'stopped', 2000, 'for stop');
    await press(KEY.slot);
    expect(d.commands.at(-1)).toEqual({ name: 'slot select', params: { 'slot id': '2' } });
    await until(() => deckView('Playback A').slotId === 2, 2000, 'for slot 2');
    expect(face(KEY.slot)?.sublabel).toBe('BACKUP');
  });

  it('records with a name from the web view and reports a refusal in words', async () => {
    const { d, port } = await hyperdeck({ noInput: true });
    await start([entry('00000001', port)], { allow: true });
    await ui({ type: 'control', deck: '00000001', req: { action: 'record', name: 'Keynote: take 2\n' }, from: 'web' });
    expect(d.commands[0]).toEqual({ name: 'record', params: { name: 'Keynote take 2' } });
    expect(sim!.notifications.at(-1)).toMatchObject({ level: 'error', text: 'Playback A: there is no video input' });
  });

  it('never formats a disk or turns remote on', async () => {
    const { d, port } = await hyperdeck({ remoteEnabled: false });
    await start([entry('00000001', port)], { allow: true });
    for (const action of ['format', 'remote', 'erase']) await ui({ type: 'control', deck: '00000001', req: { action } });
    await press(KEY.play);
    expect(d.commands.map((c) => c.name)).toEqual(['play']);
    expect(d.received.some((c) => c.name === 'remote' && 'enable' in c.params)).toBe(false);
    expect(sim!.notifications.at(-1)?.text).toMatch(/remote control is off/);
  });
});

describe('keys', () => {
  it('lays out the 5 × 3 deck as documented', () => {
    expect(KEY).toMatchObject({ decks: [0, 1, 2, 3, 4], prev: 5, next: 6, loop: 7, single: 8, slot: 9, clips: [], timeLeft: 10, clip: 11, record: 12, stop: 13, play: 14 });
  });

  it('pages decks on key 5 when there are more than five', async () => {
    const decks = [];
    for (let i = 0; i < 6; i++) decks.push(entry(`0000000${i}`, (await hyperdeck({ name: `Deck ${i + 1}` })).port));
    await start(decks);
    expect(face(4)).toMatchObject({ label: 'MORE ▶', sublabel: '1 of 2' });
    await press(4);
    expect(face(0)?.label).toBe('DECK 5');
    await press(0);
    expect(sim!.state.deck).toBe('00000004');
  });

  it('cues clips straight from the keys on a larger deck', async () => {
    const { d, port } = await hyperdeck();
    await start([entry('00000001', port)], { allow: true, deck: { columns: 8, rows: 4 } });
    const L = layout({ columns: 8, rows: 4 });
    expect(L.clips).toHaveLength(11);
    expect(face(L.clips[2]!)).toMatchObject({ label: 'CLIP 3', sublabel: 'SPONSOR REEL' });
    expect(face(L.play)?.label).toBe('PLAY');
    await press(L.clips[2]!);
    expect(d.commands[0]).toEqual({ name: 'goto', params: { 'clip id': '3' } });
  });
});

describe('setup', () => {
  it('adds, labels, moves and removes decks without sending anything', async () => {
    const a = await hyperdeck();
    const b = await hyperdeck({ name: 'Record B' });
    await start([entry('00000001', a.port)]);
    await sim!.sendUi({ type: 'add', host: '127.0.0.1', port: b.port });
    await until(() => last().decks.length === 2 && last().decks[1].connection === 'connected', 3000, 'for B');
    const id = sim!.config.decks[1]!.id;
    await sim!.sendUi({ type: 'edit', id, label: 'ISO' });
    await sim!.sendUi({ type: 'move', id, by: -1 });
    await sim!.settle();
    expect(sim!.config.decks.map((x) => x.label)).toEqual(['ISO', '']);
    await sim!.sendUi({ type: 'remove', id });
    await sim!.settle();
    expect(sim!.config.decks).toHaveLength(1);
    await sim!.sendUi({ type: 'limits', values: { timeLeftMinutes: 999 } });
    await sim!.sendUi({ type: 'limits', values: { timeLeftMinutes: 30 } });
    await sim!.settle();
    expect(sim!.config.limits.timeLeftMinutes).toBe(30);
    expect(a.d.commands).toEqual([]);
    expect(b.d.commands).toEqual([]);
  });
});

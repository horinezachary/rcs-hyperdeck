// The protocol reader and the client against the simulated deck.
import { afterEach, describe, expect, it } from 'vitest';
import { HyperDeckClient } from '../src/hyperdeck/client.js';
import { formatCommand, formatFps, formatName, parseClips, parseCommand, ResponseReader } from '../src/hyperdeck/protocol.js';
import { HyperDeckSimulator, type HyperDeckSimOptions } from '../src/sim/hyperdeck.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function until(check: () => boolean, ms = 3000, what = ''): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function deck(o: HyperDeckSimOptions = {}) {
  const sim = new HyperDeckSimulator(o);
  const port = await sim.listen(0);
  cleanups.push(() => sim.close());
  return { sim, port };
}

function client(port: number) {
  const c = new HyperDeckClient('127.0.0.1', { port, pollMs: 100, slotPollMs: 150, retryMs: 100, replyMs: 500 });
  cleanups.push(() => c.stop());
  c.start();
  return c;
}

describe('protocol', () => {
  it('reads single lines, blocks and replies split across packets', () => {
    const r = new ResponseReader();
    expect(r.push('500 connection info:\r\nprotocol version: 1.11\r\nmod')).toEqual([]);
    const a = r.push('el: HyperDeck Studio\r\n\r\n200 ok\r\n105 no disk\r\n');
    expect(a.map((x) => [x.code, x.text])).toEqual([
      [500, 'connection info'],
      [200, 'ok'],
      [105, 'no disk']
    ]);
    expect(a[0]!.params).toEqual({ 'protocol version': '1.11', model: 'HyperDeck Studio' });
  });

  it('formats commands as the deck reads them, without line breaks in values', () => {
    expect(formatCommand('transport info')).toBe('transport info\r\n');
    expect(formatCommand('record', { name: 'Act 1\r\nstop' })).toBe('record:\r\nname: Act 1 stop\r\n\r\n');
    expect(parseCommand(['goto: clip id: +1'])).toEqual({ name: 'goto', params: { 'clip id': '+1' } });
    expect(parseCommand(['play:', 'loop: true', 'single clip: false'])).toEqual({ name: 'play', params: { loop: 'true', 'single clip': 'false' } });
  });

  it('reads clip names with spaces', () => {
    expect(parseClips({ 'clip count': '2', '1': 'Walk in loop.mov 00:00:00:00 00:01:30:00', '2': 'B.mov 00:01:30:00 00:00:10:12' })).toEqual([
      { id: 1, name: 'Walk in loop.mov', start: '00:00:00:00', duration: '00:01:30:00' },
      { id: 2, name: 'B.mov', start: '00:01:30:00', duration: '00:00:10:12' }
    ]);
  });

  it('knows frame rates and names formats', () => {
    expect(formatFps('1080p2997')).toBe(29.97);
    expect(formatFps('1080i50')).toBe(25);
    expect(formatFps('4Kp60')).toBe(60);
    expect(formatFps('2Kp23976DCI')).toBe(23.976);
    expect(formatName('1080p5994')).toBe('1080p59.94');
    expect(formatName('1080p25')).toBe('1080p25');
  });
});

describe('client', () => {
  it('reads the deck on connect and sends nothing that changes it', async () => {
    const { sim, port } = await deck();
    const c = client(port);
    await until(() => c.ready, 3000, 'for the read');
    expect(c.device).toMatchObject({ model: 'HyperDeck Studio HD Plus', slotCount: 2, name: 'Playback A' });
    expect(c.transport).toMatchObject({ status: 'stopped', slotId: 1, clipId: 1, videoFormat: '1080p25' });
    expect(c.slots.get(1)).toMatchObject({ status: 'mounted', volumeName: 'SHOW-A', recordingTime: 8040 });
    expect(c.clips).toHaveLength(5);
    expect(c.remote).toEqual({ enabled: true, override: false });
    await new Promise((r) => setTimeout(r, 400));
    expect(sim.commands).toEqual([]);
    expect(new Set(sim.received.map((x) => x.name))).toEqual(new Set(['device info', 'remote', 'configuration', 'slot info', 'transport info', 'clips get', 'notify']));
  });

  it('follows changes the deck pushes, and timecode while playing', async () => {
    const { sim, port } = await deck();
    const c = client(port);
    await until(() => c.ready);
    sim.playFromPanel();
    await until(() => c.transport?.status === 'play', 1000, 'for play');
    await until(() => c.transport!.timecode > '00:00:00:05', 2000, 'for timecode');
    sim.setSlot(2, { status: 'error' });
    await until(() => c.slots.get(2)?.status === 'error', 1000, 'for the slot');
    sim.setRemote(false);
    await until(() => c.remote?.enabled === false, 1000, 'for remote');
  });

  it('reports a refused command in words', async () => {
    const { sim, port } = await deck({ remoteEnabled: false });
    const c = client(port);
    await until(() => c.ready);
    await expect(c.command('play')).rejects.toThrow('remote control is off on the deck');
    sim.setRemote(true);
    sim.setSlot(1, { recordingTime: 0 });
    await expect(c.command('record')).rejects.toThrow('the disk is full');
  });

  it('reads the clip list again after a recording', async () => {
    const { port } = await deck();
    const c = client(port);
    await until(() => c.ready);
    await c.command('record', { name: 'Take 1' });
    await until(() => c.transport?.status === 'record', 1000, 'for record');
    await c.command('stop');
    await until(() => c.clips.some((x) => x.name === 'Take 1.mov'), 2000, 'for the new clip');
  });

  it('waits when another controller holds the deck, and connects on reconnect', async () => {
    const { sim, port } = await deck({ singleClient: true });
    const other = client(port);
    await until(() => other.ready);
    const c = client(port);
    await until(() => c.connection === 'busy', 2000, 'for busy');
    const tries = sim.connections;
    await new Promise((r) => setTimeout(r, 500));
    // No retries while it is busy: retrying could take the deck the moment the other controller blinks.
    expect(c.connection).toBe('busy');
    expect(sim.connections).toBe(tries);
    other.stop();
    await new Promise((r) => setTimeout(r, 50));
    c.reconnect();
    await until(() => c.ready, 2000, 'for the reconnect');
  });

  it('reconnects after the deck drops the connection', async () => {
    const { sim, port } = await deck();
    const c = client(port);
    await until(() => c.ready);
    sim.dropClients();
    await until(() => !c.ready, 1000, 'for the drop');
    await until(() => c.ready, 3000, 'for the reconnect');
    expect(sim.commands).toEqual([]);
  });
});

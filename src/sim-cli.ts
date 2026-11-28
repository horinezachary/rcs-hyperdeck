// `npm run sim`: two pretend HyperDecks on 127.0.0.1, ports 9993 and 9994. Add them in the module's Setup.
//
//   npm run sim                     Playback A (9993) and Record B (9994)
//   npm run sim -- --single         decks take one controller at a time, like models before 2023
//   npm run sim -- --remote-off     remote control turned off on Playback A
//   npm run sim -- --no-input       no signal at Record B's input
//   npm run sim -- --low            Record B has 12 minutes of recording time left
//   npm run sim -- --fast           recording time falls 30 times faster (to watch the time-left alert)
//   npm run sim -- --no-disk        Record B's slot 1 is empty
//   npm run sim -- --port 9993      first port (the second deck is the next one)

import { defaultSlots, HyperDeckSimulator } from './sim/hyperdeck.js';

const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const portArg = args.indexOf('--port');
const first = portArg >= 0 ? Number(args[portArg + 1]) : 9993;

const a = new HyperDeckSimulator({ name: 'Playback A', model: 'HyperDeck Studio HD Plus', singleClient: has('--single'), remoteEnabled: !has('--remote-off') });
const bSlots = defaultSlots();
bSlots[0] = { status: has('--no-disk') ? 'empty' : 'mounted', volumeName: 'REC-1', recordingTime: has('--low') ? 12 * 60 : 3 * 3600 + 40 * 60, clips: [{ name: 'Keynote ISO.mov', frames: 30 * 600 }] };
const b = new HyperDeckSimulator({
  name: 'Record B',
  model: 'HyperDeck Studio 4K Pro',
  videoFormat: '1080p30',
  slots: bSlots,
  singleClient: has('--single'),
  noInput: has('--no-input'),
  timeScale: has('--fast') ? 30 : 1
});

const pa = await a.listen(first);
const pb = await b.listen(first + 1);
console.log(`HyperDeck simulator: "${a.name}" on 127.0.0.1:${pa}, "${b.name}" on 127.0.0.1:${pb}`);
console.log('Ctrl+C to stop.');
const stop = async () => {
  await Promise.all([a.close(), b.close()]);
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

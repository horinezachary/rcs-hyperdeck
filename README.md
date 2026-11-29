# HyperDeck

A [Rack Control Surface](https://github.horinetech.com/rcs-releases/) module for Blackmagic HyperDeck disk
recorders (HyperDeck Studio, Extreme and Shuttle). It shows what each deck is doing, recording, playing or
stopped, with its clip, timecode, slots, recording time left and video format, raises alerts for low recording
time, missing or failed disks, no video input, remote control turned off and a deck that stops answering, and
puts play, stop, record and clip cueing on the Stream Deck.

- **Decks**: a card per deck with its state, timecode, clip, active slot and time left, format and input, and
  its alerts. Tap a card (or its key) to select it. With Allow controls on, a bar under the cards plays, stops,
  records and cues the selected deck.
- **Clips**: the selected deck's clips with their lengths. With Allow controls on, a tap cues one.
- **Alerts**: every active alert, worst first, and the event log since the module started (alerts, recordings
  started and stopped, playback, commands sent).
- **Setup**: decks by address (port 9993 unless set), up to 8, Reconnect for a deck another controller holds,
  Allow controls and the time-left limit.

On a taller touchscreen (1920×1080) the deck cards share the height in rows, with a larger timecode, every
slot with its time left and the clips around the current one. The 1920×440 bar is unchanged.

The web view has the same pages with more detail: model, software and protocol version, every slot, the file
format, controls on every deck card, **Record with a clip name**, every clip with Cue, and the whole event log.

## Stream Deck

| Key | Does |
| --- | --- |
| 1-5 | Decks (key 5 pages when there are more than 5). Press to select. Red while recording, with the time left |
| 6 | Previous clip |
| 7 | Next clip |
| 8 | Loop on / off |
| 9 | Single clip on / off |
| 10 | The next slot that has a disk |
| 11 | Recording time left on the selected deck's disk. Press for the Decks view |
| 12 | The clip and timecode. Press for the Clips view |
| 13 | **RECORD**: arms on the first press, records on a second press within 3 seconds |
| 14 | **STOP**: arms first while the deck records, stops playback at once otherwise |
| 15 | PLAY |

Every key but the deck keys and keys 11 and 12 needs **Allow controls** on in Setup; with it off they read
VIEW ONLY. Loop and single clip are options of the play command, so while a deck is stopped keys 8 and 9 hold
them for the next PLAY (the key says NEXT); while it plays they go to the deck at once.

On a larger deck (an XL, 8×4, or a Stream Deck + XL, 9×4) the top row holds more decks, the controls start the
second row, the keys after them cue clips directly (the last pages when there are more), and the bottom row
starts with time left and the clip and ends with RECORD, STOP and PLAY. This needs controller 0.21.0 or later;
older controllers show the 15-key layout.

## The deck is the source of truth

Everything shown is read from the decks and kept only in memory. State holds which deck the panel and keys work
on; config holds the deck list, the time-left limit and the Allow controls switch, so named saves carry exactly
those. Starting, restoring a save, resuming after a power cut and reconnecting only read. Commands go out only
when someone presses a key or a button, only with Allow controls on (off by default), and RECORD, and STOP while
recording, always ask first. After a command the module reads the deck again and shows what it reports.

The module never formats a disk and never turns a deck's remote control on: if remote is off on the deck, it
says so and the deck refuses commands until someone turns it on at the deck.

The protocol has no login, so the module keeps no secrets.

## One controller at a time

HyperDecks from before 2023 take one controller at a time, and an ATEM switcher, Companion or another unit
counts. A deck that is already held answers this module with "120 connection rejected". The module then shows
the deck as IN USE and **stops trying**: retrying would take the deck away from the switcher the moment it
dropped for a second. Free the deck, then press Reconnect in Setup. The same goes the other way: while this
module is connected to an older deck, nothing else can connect to it, so leave a deck the switcher needs out of
Setup.

## What it reads and writes

The HyperDeck Ethernet Protocol: plain text over TCP 9993, no login. Commands and replies as in Blackmagic's
HyperDeck manual (Developer Information).

| | Commands |
| --- | --- |
| On connect | the deck sends `500 connection info`; then `device info`, `remote`, `configuration`, `slot info` for each slot, `transport info`, `clips get`, and `notify` with transport, slot, remote and configuration on, so the deck pushes `502`, `508`, `510` and `511` changes to this connection. `notify` changes nothing on the deck |
| Every second | `transport info` (timecode does not come by itself) |
| Every 5 s | `slot info` for each slot (recording time left) and `remote` |
| When it changes, and every 30 s | `clips get` (after a slot change, a disk going in or out, a recording starting or stopping) |
| Commands | `play` (with `loop` and `single clip`), `stop`, `record` (with `name`), `goto: clip id` (a number, `+1` or `-1`), `slot select: slot id` |

Caveats, all from Blackmagic's manual and the open-source readers of it rather than a real deck:

- **Recording time left** is the deck's own `recording time` for the active slot, at the current format.
- **No video input** shows only on decks that report `input video format` (newer models), and only when it
  reads `none`.
- **Dropped frames** are not in the protocol.
- **Commands have only been tried against the simulator.** Ask before pointing a development build with Allow
  controls on at real show equipment.

## Develop

Node.js 22 or later, and a checkout of the main `rack-control-surface` repo, which holds the SDK until it is
published to npm.

```sh
# next to this folder: git clone …/rack-control-surface && cd rack-control-surface && npm install && npm run build
npm install            # links the SDK from ../rack-control-surface when it is there
npm run link-sdk -- C:\src\rack-control-surface    # or point at a checkout somewhere else (or set RCS_REPO)
npm test               # protocol, client and module tests against the simulator and the SDK's fake controller
npm run sim            # two simulated decks: "Playback A" on 127.0.0.1:9993, "Record B" on :9994
npm run dev            # the rack simulator; add the decks in Setup (127.0.0.1, ports 9993 and 9994)
```

Start the simulator with a fault: `npm run sim -- --single` (decks take one controller at a time),
`--remote-off`, `--no-input`, `--low` (12 minutes left on Record B), `--fast` (recording time falls 30 times
faster), `--no-disk`; see `src/sim-cli.ts`. `RCS_HYPERDECK_POLL_MS`, `RCS_HYPERDECK_SLOT_MS` and
`RCS_HYPERDECK_RETRY_MS` read faster during development.

## Releasing

Every merge to the default branch is a release (`.github/workflows/release.yml`), versioned from the PR title:
`feat:` is a minor bump, `!:` or `BREAKING CHANGE` a major one, anything else a patch; `[skip release]` skips it.
The workflow tests, stamps the version into `module.json`, packs, signs and publishes `hyperdeck-<version>.zip`
and its `.sig` as a GitHub release here, where units find it through the module index in
[horinezachary/rcs-releases](https://github.com/horinezachary/rcs-releases). It needs two Actions secrets:

- `RCS_SIGNING_KEY`: the module's private signing key. Make one with
  `node node_modules/@rcs/module-sdk/dist/pack-cli.js keygen`, keep `rcs-signing.key` safe (it is
  git-ignored), and add the printed public key to this module's entry in `index.json` in rcs-releases.
- `RCS_SOURCE_TOKEN`: a fine-grained token with Contents read-only on `rack-control-surface`, so the
  workflows can link the SDK from it. CI uses the tag in `package.json` `rcs.sdkRef`.

## Icon

`assets/icon.svg` is the Blackmagic Design mark, taken from [Simple Icons](https://simpleicons.org) 15.0.0
(`blackmagicdesign.svg`; the drawing is CC0). Blackmagic Design and HyperDeck are trademarks of Blackmagic
Design Pty. Ltd. The mark is used only to show which equipment this module works with. This module is not made
or endorsed by Blackmagic Design.

## Layout

| Path | What |
| --- | --- |
| `src/index.ts` | The module backend: keys, arming, config and the messages its UIs send |
| `src/decks.ts` | Every configured deck: one client each, the views the UIs draw, alerts, the event log and `control()`, the only way a command reaches a deck |
| `src/hyperdeck/client.ts` | The connection to one deck: the first read, `notify`, polling, one command on the wire at a time, reconnects, "connection rejected" |
| `src/hyperdeck/protocol.ts` | Reply parsing, command formatting, transport, slot, clip and device fields, error codes in words |
| `src/rules.ts` | Alerts from what a deck reports |
| `src/sim/hyperdeck.ts`, `src/sim-cli.ts` | The simulated deck |
| `ui/index.html` | Panel UI (1824×440, or 1824×1080 on a 16:9 screen) |
| `web/index.html` | Web view pages: Decks, Clips, Alerts, Setup |

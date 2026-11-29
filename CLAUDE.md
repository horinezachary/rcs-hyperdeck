# HyperDeck module

A Rack Control Surface module for Blackmagic HyperDeck recorders; see README.md. Built like the other module
repos (rcs-videohub-router, rcs-Pixera): SDK linked from a rack-control-surface checkout, signed releases on
every merge to the default branch.

## Working agreement

Features go on a branch and a pull request. Zac reviews, then merges. Title PRs `feat: ...` for features and
`fix: ...` for fixes; the title decides the version bump.

## Real decks

HyperDecks on a show are live equipment. Reading from them is fine. **Ask Zac before sending any command to a
real deck** (play, stop, record, goto, slot select, or anything else that is not a read). Develop against the
simulator (`src/sim`, `npm run sim`). Never send `format` or `remote: enable`.

Older decks take one controller at a time: connecting to one can lock out the ATEM switcher that uses it. Check
with Zac before adding a real deck that a switcher needs.

The deck is the source of truth: config and state hold only the module's own settings; start, restore and
reconnect only read; commands go out only on an operator action with Allow controls on. RECORD, and STOP while
recording, always ask first.

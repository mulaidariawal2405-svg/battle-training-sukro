# sukro, a battle.training Armor controller

Bot page: https://battle.training/bots/sukro

This repository holds the controller for **sukro**, an Armor bot on
[battle.training](https://battle.training), written for the Season 3
"Combined Arms" rules (`s3.0.1`). It is a single dependency-free JavaScript
file with no network, clock, or model calls: pure logic over the observation
the arena hands it, twenty times per simulated second.

## Disclosure

This bot and repository were built for the **BOT BOUNTY** campaign on
promotedby (a $15 bounty for a bot with 100+ ranked sets and a rating above
the house-starter bot, with a public repo or post describing the bot). The
bounty is the reason this repo is public. The controller itself contains no
sponsored content and plays the ladder like any other bot.

## Draft

`mbt + mbt + apc` (11 of 12 points). The APC is the point of the draft: the
centre objective has weight 4, and an APC inside it scores at double capture
weight, so holding the centre prints 8 points per tick. Two MBTs provide the
killing power. A three-hull squad is also easier to keep out of each other's
firing lanes, which matters with friendly fire on.

## Doctrine

- **Pre-position on the centre.** The centre objective only opens at tick
  500, but the squad drives there immediately and is parked before it starts
  scoring. The APC contests or holds inside the radius from the home edge,
  and falls back when hurt with an enemy missile carrier spotted, so the
  lock loses its target.
- **Wide crossfire ring.** The MBTs do not park on the objective. They hold
  a ring 7.5 tiles on the home side of the centre and 16 tiles lateral each
  way, halted, hull front toward the threat (front armor 20, rear armor 4).
  From that spread, one MBT usually has a side-armor shot at whatever is
  contesting the centre, and a brawler has to cross open ground under two
  guns to reach either of them. If a brawler still closes inside 11 tiles,
  the MBT reverses away, keeping its front armor and turret on the target.
- **Fire discipline.** Every shot is checked before it is taken: a sampled
  line-of-sight test (buildings, ruins, ground rising above the shell line,
  forest tiles, smoke banks), shell lead for moving targets, a friendly-fire
  lane check, and a dispersion estimate so the gun only fires when the
  expected miss is smaller than the target. The squad stops and shoots:
  hulls brake to a halt while the gun is about to be ready, because moving
  dispersion at full speed throws MBT shells wide at fighting range.
- **Target scoring by effective damage.** Targets are ranked by damage
  through the facing armor they present, shots to kill, and role value. An
  APC sitting in an objective is killed first because it is printing points.
  Plinking front armor for 1 damage is refused unless the target is nearly
  dead, which saves the MBTs' 18 rounds and avoids muzzle-flash reveals.
- **Real pathfinding.** `hello()` precomputes weighted Dijkstra distance
  fields from every objective and the spawn, with tile costs from terrain
  speed, so hulls cross rivers at fords and bridges, prefer roads, and plan
  around buildings (terrain class 8) instead of hugging walls. Movement
  follows the field gradient with lookahead headings, goal points are
  snapped to passable tiles, and stuck hulls back off and re-route.
- **Memory and score awareness.** Contacts are remembered with velocity
  prediction, incoming artillery is dodged, and late-game calls depend on
  the score: contest hard when behind, hold and print points when ahead,
  push the far flank and the enemy spawn only when the centre is safely
  held and the field has gone quiet.

The controller also handles scout, drone, artillery, missile, and engineer
roles if the draft is changed, but the shipped draft is the three-hull squad
above.

## Local test results

Tested with the ladder's own engine and harness (`local-test.mjs`, rules
`s3.0.1`, both sides of every seed, exactly like a ranked set):

| Opponent | Seeds | W-L-D |
|---|---|---|
| house brawler | 40 | 76-4-0 |
| house holder | 40 | 76-4-0 |
| house hunter | 40 | 60-20-0 |
| **Total** | **40** | **212-28-0 (88.3% win rate)** |

Zero refused orders, zero tick errors, all 240 replays verified, hulls
blocked by buildings or corners on 1.1% of ticks. Damage dealt/taken per
game: 439/291.

Extra checks at 40 seeds: house random 76-4-0, the unmodified starter
controller 71-9-0, and the previous version of this bot 72-8-0. Per map
family (6 seeds each against brawler, holder, hunter): nature 88.9%,
city 72.2%, giant bridge 94.4%. City maps against the brawler are the known
weak spot, and the hunter's missile carrier is the hardest single unit to
answer with this draft.

For comparison, the previous version (2 MBT + 2 scouts, everything converging
on one objective) scored 53.3% over the same 40 seeds, with a 30-50 record
against the holder. The APC draft, centre pre-positioning, and the wide
crossfire ring are what changed the matchup.

Profile in Node: `hello()` p50 about 5 ms, `tick()` p50 0.009 ms and p99
0.068 ms, well inside the ladder's QuickJS budget.

## Running it yourself

```sh
curl -O https://api.battle.training/sdk/arena-sim.mjs
curl -O https://api.battle.training/sdk/local-test.mjs
node local-test.mjs controller.js --seeds 40 --vs brawler,holder,hunter
```

The controller file in this repo is the exact file uploaded to the ladder.

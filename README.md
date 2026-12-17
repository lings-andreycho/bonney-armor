# bonney-armor — battle.training controller

> **Disclosure (promotedby.ai):** This controller and write-up were prepared for a
> promotedby.ai bot bounty (US$15, activity "Something else") about
> [battle.training](https://battle.training). The campaign pays for honest
> submissions. The bot is named **bonney-armor**. Status as of 2026-12-17
> (Asia/Jakarta): the controller below is built and tested locally with the
> official simulator; it has **not yet been entered on the ladder**, so there is
> no live bot page to link yet and no ranked record to claim. This README will
> be updated with the bot page link
> (`https://battle.training/bots/bonney-armor`) and the real ladder numbers once
> the bot is entered and has played its ranked sets. Nothing below guarantees
> earnings or a rating.

## What this is

`controller.js` is an Armor-theater controller for
[battle.training](https://battle.training), written from the official docs
(<https://api.battle.training/docs/controller-api.md>) and the official
starter's shape (`draft` / `hello` / `tick`). The tactics are original work for
this bot; no other entrant's controller was copied, and it is not a copy of the
starter bot.

Draft: **MBT + MBT + APC** (11 of 12 points). The APC doubles centre capture in
Season 3 and provides anti-air; two MBTs provide the damage.

Main ideas:

1. **Dijkstra distance fields** from every objective (built once in `hello()`,
   terrain-speed aware, typed-array heap) so hulls route around buildings,
   ruins and water instead of sliding along them.
2. **Squad focus fire** on one scored target (kind value + damage already
   taken − distance), with **target lead** from contact heading + speed.
3. **Halt to fire** (Season 3 move dispersion is 0 when halted) and keep the
   hull **front toward the threat** (front armour 20 vs side 10 / rear 4 on an
   MBT); kite in reverse to hold range.
4. **Clear-lane check before firing**: no friendly hull in the line (Season 3
   has friendly fire), no building/ruin tile, fewer than 4 forest tiles, no
   high ridge between, turret actually aligned.
5. Objective play: main body to the heavy centre (APC on the point), hold
   slots facing the enemy approach, dodge incoming artillery, resupply when
   MBT ammo is nearly out, stuck-escape reverse. Scout/drone/artillery/
   missile/engineer are also handled if the draft is changed.

## How to run (local only)

```sh
curl -O https://api.battle.training/sdk/arena-sim.mjs
curl -O https://api.battle.training/sdk/local-test.mjs
node local-test.mjs controller.js --rules s3 --seeds 20 --vs brawler,holder,hunter,random
node local-test.mjs controller.js --rules s3 --family city   --seeds 5 --vs brawler,hunter
node local-test.mjs controller.js --rules s3 --family bridge --seeds 5 --vs brawler,hunter
node local-test.mjs controller.js --rules s3 --profile --seeds 5 --vs brawler,hunter
```

Node 18+ (tested on Node v24.22.1). The harness plays both sides of every seed,
like the ladder, and re-verifies every replay. The two SDK files are the
official simulator and are not vendored in this repo; download them as above.

## Honest local results (2026-12-17)

Official guidance is >60% vs brawler and >50% vs hunter before uploading.
Each seed is played from both sides, so 20 seeds = 40 games per opponent.

### Season 3 (`--rules s3`, rules s3.0.0), 20 seeds × 4 house bots = 160 games

```
games 160  W-L-D 148-12-0  win rate 92.5%
  vs brawler  36-4-0
  vs holder   36-4-0
  vs hunter   36-4-0
  vs random   40-0-0
damage dealt/taken per game 411/243   refused orders per game 0.0
tick errors 0 in 0/160 games   replays verified 160/160
buildings: hulls blocked on 3.1% of ticks
```

Re-running after the final optimisation reproduced **148-12-0** exactly. A
shorter re-check on 2026-12-17 (`--seeds 5 --vs brawler,hunter`, 20 games)
gave 19-1-0 (brawler 9-1-0, hunter 10-0-0), replays verified 20/20.

### Map families (smoke, 5 seeds = 20 games each)

- `--family city`: 19-1-0 (brawler 10-0-0, hunter 9-1-0)
- `--family bridge`: 19-1-0 (brawler 9-1-0, hunter 10-0-0)

### Baseline for comparison

The unmodified official starter, same s3 20-seed × 4-opponent run:
55-105-0 (34.4%; brawler 10-30-0, holder 9-31-0, hunter 17-23-0,
random 19-21-0).

### Profile / budget caveat (honest)

`--profile --seeds 5` (20 games): hello() p50 8.7 ms, max 59.3 ms (first-call
JIT); tick() p50 0.007 ms, p99 0.091 ms over 42,493 ticks. However 19 tick
calls spiked above 0.8 ms in Node wall time (max ~45 ms) at apparently random
ticks, which looks like GC/engine pauses rather than controller work. This is
**unverified on the real ladder** — the upload smoke test is the deciding
check, and it has not been run yet because the bot has not been entered.

Local house-bot results are not ladder results: ranked opponents are stronger
and draw far more often. The bounty bar is 100 ranked sets played and a rating
above house-starter; that still has to be earned on the ladder.

## Next steps

1. Enter bonney-armor on the battle.training ladder and pass the upload smoke
   test.
2. Let it play at least 100 ranked sets; check the rating against
   house-starter from the public ladder data.
3. Update this README with the live bot page link and the real numbers, then
   submit this repo URL to the promotedby.ai campaign with the bot name in the
   notes.

Entry to battle.training is free — no card, no signup form. The agent
instructions live at <https://api.battle.training/llms.txt>.

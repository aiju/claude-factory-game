# Implementation notes

Kept by the implementer. Newest first within each section. Keep entries to a
line or two.

## Calls made

Decisions taken where the docs were silent, departures from anything marked
*suggested*, and tunables changed from the design doc's starting values.

- **M3.6 step 2, hub forecourt: built, measured, misses its targets, off by default** (`ZONES.hub`; tests in `tests/m36.test.ts` switch it on). Dock-zone code is deleted.
  - **What is built.** One zone on the hub's front:
    - three tracks on the drive-through rows (3.8, 5.6 and 7.4 m out), 9 m either side of the centre line, two stands each;
    - a queue beyond each end, one lane out from the outer row. Where a building blocks that, it moves one or two lanes further out, and an end with no room gets no queue;
    - the step 1 controller, plus three options for testing: `flipping`/`oneWayEnd`, `trackOrder` (which track to fill first) and `admitOnLine` (the first in line may be let in anywhere on the queue line, not only at its head).
    - Queue order is now position along the line, then arrival. Plain arrival order deadlocked: the first to arrive could be stuck behind someone it couldn't pass.
  - **Parking.** Front bays share ground with the tracks, so they are gone with the zone on. Measured with 12 and 20 haulers on `m36-roomy` (4 seeds):
    - side bays kept as well: 63 parts with 20 haulers, but one 287 s stall and 43 squeezes per run. Haulers leaving the side bays meet the forecourt's exits;
    - all bays behind the hub, rows 7 m apart: 58 and 53, no stall over 10 s. That is what was used below (`PARKING.front 0, side 0, behindRowGap 7`).
    - Bay positions are not checked against buildings. Rows 7 m apart would put the gap scenario's 30 haulers inside the fabricators, so the default stays 2.6 m.
  - **Measured.** Parts in 10 minutes (crafts for `m36-open`), `npm run traffic`, mean of 4 seeds:

    | | zones off | best hub zone | target | flipping | queue 2 lanes out | no near-enough, no clipping |
    |---|---|---|---|---|---|---|
    | m36-open, 12 (crafts) | 197 | **104** | ≥230 | 53 | 104 | 100 |
    | m36-roomy, 12 | 54 | **58** | ≥60 | 14.5 | 56 | 52 |
    | m36-roomy, 20 | 59.5 | **53** | ≥64 | 20 | 51.5 | 50.5 |
    | m2, 6 / 12 / 20 | 44.5 / 47.5 / 51 | 42 / 50.5 / 50 | no fewer | 43.5 / 37.5 / 29.5 | 39.5 / 51 / 51 | 39.5 / 45 / 42 |

    - "Best hub zone" is one-way in from the hub's right (end 1), outer track first, admit on the line, bays behind: the defaults in `ZONES` now, apart from `hub`.
    - Its worst stall is 10 s or under in every case, but squeezes are 0.2 to 3.8 per run, not 0.
    - So **every target is missed**. m2 holds within noise; `m36-roomy` 12 is 2 short; `m36-roomy` 20 is 11 short and below zones off; `m36-open` is half of zones off.
  - **Variants that did worse.** Each was measured against the best configuration above:
    - inner track first (as designed), admitting only at the queue head: m2 40.5 / 50.5 / 53, `m36-open` 77, `m36-roomy` 35.5 / 44.5;
    - one-way in from the left (end 0) against from the right (end 1), both otherwise as designed: mixed. Left was worse on m2 (35 / 43 / 39 against 39 / 51.5 / 48) and a little better on the `m36` cases (100 and 47 / 48 against 94.5 and 43 / 46.5). Right was kept;
    - requiring a hauler at the queue head to face along the line before it is let in deadlocked (70 to 90% of road time queued). A hauler that stopped at the head facing away never lined up.
  - **How often a track takes a hauler** (best configuration, per track, median gap between admissions, shortest in brackets):

    | | outer | middle | inner | all tracks |
    |---|---|---|---|---|
    | m2, 20 | 6.0 s (2.6) | 7.8 s (3.4) | 12.8 s (3.8) | 14 a minute |
    | m36-roomy, 20 | 6.8 s (3.1) | 15.6 s (3.6) | 23 s (4.4) | 12 a minute |
    | m36-open, 12 | 12 s (4.1) | 17.5 s (4.6) | 47 s (5.0) | 8 a minute |

    - A visit is about 2 s queued, 5 s from admission to the stand, 0.6 s working and 2.4 s to get out. The run-in from the queue to the stand is most of it.
    - On `m36-open` the run-in takes 11 s. The smelters stand right beside the hub's ends, so the queues are pushed out over the smelters' own kerbs. Haulers leaving those smelters cross the run-in.
    - So the shortfall is not track capacity. The middle and inner tracks are idle most of the time, and more stands per track would not help. The time goes on getting from the queue to a stand.
  - **The three assumptions, tested on the hub zone:**
    - **Flipping beats fixed one-way: false.** One-way wins in every case, by 2× to 4× on the busy ones. With flipping, 26 to 52% of road time is spent queued: a flip waits for the zone to drain, and both queues wait meanwhile.
    - **Queues one lane out don't obstruct the gate: holds.** Two lanes out measured the same within noise.
    - **Near-enough and the tree-clip licence can go: not yet.** Without them (`DRIVE.nearEnoughAfter` and `wedgedAfter` set to never), output drops by 3 to 8 parts with 12 and 20 haulers, and one run had an 11 s stall. They are probably still earning their keep at the building docks, which have no zones, rather than at the hub. Left in.
  - Gaps (step 4) are not started.
- **M3.6 step 1, dock zones: built, measured, dropped** (`src/sim/zones.ts`; the dock-zone code was deleted in step 2). Save version 8.
  - **What is built.** Dock zones as derived data, rebuilt when buildings change:
    - two straight tracks along the front (kerb and one lane out), 4 m either side of one stand each;
    - a queue line 6 m beyond each gate and one lane further out;
    - a dead end (kerb track only, in forwards, backed out) where a building closes one end.
    - Zone state (direction, admissions since the last flip, flip pending) is saved in `WorldState.zones`. What each hauler is doing is saved on it: `zFor` (heading for a zone: which end, and when it joined the queue) and `zIn` (on a track: which track and stand, on the way out or not).
  - **The controller**:
    - one direction at a time; the direction flips after 4 admissions, or when the favoured queue is empty, once the zone has drained;
    - FIFO queues, and a hauler asks on reaching the head of its line;
    - a stand is taken until its hauler is working, then the next may follow it in;
    - the way out is part of the claim;
    - on a track a hauler has right of way and watches only for contact, except someone ahead on its own track;
    - zone ground costs 5 per metre in planning.
  - `npm run traffic` reports queued time separately, and stalls no longer include queueing.
  - **Fixes the first runs needed** (kept):
    - lining up along the queue line before going in;
    - "already on the track" also requires facing along it;
    - an exit counts as done once past the gate;
    - entering haulers line up on the track's own axis, inside the queue line;
    - a dead-end exit backs out 3 m past the gate to have room to turn.

  - **Measured.** Parts or smelts in 10 minutes, single runs (`npm run traffic`) or means of 4:

    | | zones off | dock zones on | pass-through near docks (bound) |
    |---|---|---|---|
    | M2 chain, 6 haulers | 46 | 0 | 50 |
    | M2 chain, 12 haulers | 46 | 4 to 8 | 76 |
    | Two smelters in open ground (`m36-open`), 12 haulers | 197 | 190 | 277 |

  - **Why the M2 chain fails.**
    - Four of its five docks (both extractors, both smelters) face into one courtyard about 15 m across, so their run-ins and queues overlap.
    - With 4 m runs and the queue 6 m out: both extractors become dead ends, closed by real buildings at one end. The two smelters either clash with another zone's ground, or become dead ends if clashes are allowed to make them.
    - Dead ends lock up. The hauler backing out needs room to turn at the mouth, and that is where the next ones queue.
    - So the assumption that each dock has room for its own zone does not hold for the benchmark layout.
  - **Why open ground gains nothing.**
    - In `m36-open` every trip starts or ends at the hub, and the hub has no zone yet. So most of the 277 bound is probably at the hub.
    - The smelter zones cost about as much as they save. Each track takes a hauler about every 6 to 8 s: a long drive from the queue, stop, 0.6 s of work, pull clear.
  - The three listed assumptions are not tested yet. Flipping, queue position and near-enough all depend on zones that work.
- **Traffic, second pass** (Emily: back to M3.5 after M5). Measured first:
  - Ghost check: letting haulers drive through each other gives 53 parts, so driving and docking alone are fine. The cost is all interaction.
  - Timing each dock visit showed the last 8 m into a smelter or extractor dock took 7.3 s, against 3 s for ghosts. A second hauler waited for the first to clear the single lane.

  Changes:
  - **Two lanes at building docks**: at the kerb, and beside it 1.7 m further out (double parked). Both pull away forwards. (M3.5)
  - **The hub is drive-through**: three rows parallel to its front, 3.8, 5.6 and 7.4 m out, clear of the parking row. They replace the five nose-in lanes, so no more backing out of the hub. (M3.5)
  - **Choosing which end to enter a dock** now also counts the turn on leaving. For a pickup that is towards the delivery; otherwise back the way it came. Neutral within noise; kept because it is what a driver would do. (M3.5)
  - **Give-way margins**: right-of-way margin 0.35 → 0.2 m, time slack 0.7 → 0.4 s. Swept; about +4 parts. (M3.5)
  - **Near enough**: a dock is reached within 3 m after 4 s close to it (was 2.2 m after 10 s). This cuts the long circling cases. (M3.5)
  - **A hauler pulling away from a dock has right of way** for 8 s or 7 m. Neutral within noise; kept as the rule a person would expect. Save version 7. (M3.5)
  - **Bug fixes found on the way:**
    - A hauler that had backed up for its full 3 s with a wall still ahead froze forever. Now it backs up another second.
    - Forward loops could swing through the hub's parking row and fail, so a lone hauler circled there for a minute. Loops now need 0.8 m of room and avoid the parking row.
    - Corridors one cell wide (blocked left and right) now cost 20 per metre in route planning; diagonal ones don't, since the M2 chain's docks rely on them.
    - A squeeze now only ends once the hauler no longer overlaps anyone.
    - Squeezing starts after 6 s stopped with others about (was 10 s).
- **Power** (`src/sim/power.ts`; numbers in `src/data/buildings.ts`, `src/data/links.ts` and `POWER` in tunables). Save version 6. (M5)
  - Wiring: two buildings are wired if their footprints are within 12 m of each other. A pylon reaches 12 m to a building and 30 m to another pylon. Networks are union-find over that graph, rebuilt when anything is placed or removed. The wires drawn are the shortest set that joins each network (a minimum spanning forest), from a small insulator post on each building.
  - Supply: the hub gives 30 all the time, and a generator gives 20 while burning (1 coal per 10 s).
  - Demand, only while working: extractor 4, smelter 5, fabricator 6. A conveyor draws 2 and an arm 1 while carrying anything, from its source's network.
  - What this means on the M2 chain: it draws 24 when everything works, so it fits on the hub alone. Its four conveyors bring it to 32, just over.
  - Brownout: each network's share is min(1, supply / demand), applied as a speed factor to its buildings and to links leaving them. A generator burns at full speed whatever its network.
  - A building whose network has no supply at all shows Unpowered whatever else is the matter, and does nothing.
  - Lights: windows and power lights dim with the share and flicker a little in a brownout. They go dark with no supply. The hub's are always lit.
  - Generator and pylon are now buildable: keys 4 and 5. **The link tool moves from 4 to C.**
  - A pylon is a 0.8 m footprint. Like any building it is padded for haulers and refused if it would cut a dock off from the hub.
  - Power overlay (P): the outer edge of each network's 12 m reach, cyan when it has enough, yellow in a brownout, red with no supply. Pylon-to-pylon reach is drawn dashed.
  - While placing: cyan lines to whatever the ghost would be wired to, and a note ("No power within reach here. A pylon can bring it.") for something that would be unpowered. It is a note, not a refusal.
  - The info bar shows the hub's network as demand / supply, in amber when short. A building's panel shows what it uses or supplies, and its network's totals.
  - Tests that placed buildings away from the hub now wire them up with pylons (`powerUp` in `tests/helpers.ts`). The M4 road-fade bound went from 40% to 50%, since that chain now runs in a slight brownout.
- **Smoother road edges** (Emily: roads looked "very Bresenham"). Drawing only; the sim still decides road and track per 1 m cell.
  - The shader used to get an on/off value per cell, so edges stepped along diagonals and lone road cells showed as beads.
  - It now gets a value that is continuous in wear but steps at each cell's level. It reads it with a bicubic (B-spline) lookup, nudged up to 0.45 m by noise so edges wander a little.
  - The road edge is drawn crisply on the halfway contour, about a pixel wide at any zoom. The B-spline lookup alone fades lone cells.
  - Next step, if wanted: road ribbons traced from the wear field (the road graph in `design.md`'s "Later"). (M4)
- **Links** (`src/sim/links.ts`, numbers in `src/data/links.ts`). State is in `WorldState.links`; save version 5. (M4)
  - Sockets: about one every 2.5 m along a building's back and sides, 1.1 m up; never on the dock face. One link per socket.
  - The tool chooses the type: an arm if a pair of sockets facing each other is within 3 m, otherwise a conveyor (3–60 m). There is no type picker.
  - What a link carries is worked out live, not stored: whatever the source makes that the destination uses. The hub makes and uses everything. Refused with "Nothing to carry: ..." if that is empty.
  - Conveyor route: 1 m straight out of each socket, then straight across, or round buildings with one or two bends (a handful of candidate routes, the shortest clear one wins). No waypoints for the player yet. Conveyors don't go over buildings.
  - Conveyor height: one level run at 3.2 m over the highest ground beneath it, and 0.9 m over any conveyor it crosses (the newer goes up). Ramps rise 0.6 per metre from each socket. Short ones are lower and peak in the middle.
  - Supports go every 8 m or less, sliding up to 2.5 m along the route to find ground that is clear of footprints, docks, parking bays, cliffs and other supports. They clear trees and rocks under them. They are solid to haulers (a 0.2 m post, planned round like a tree), and a building can't be placed on one or under a conveyor.
  - Rates: conveyors carry 2 items/s (1 m/s, 0.5 m apart). Arms carry 1.2 items/s, one item at a time.
  - A single-item link keeps taking from its source while there is room on the belt, so a long belt fills and backs up. A link from the hub picks round-robin among what the destination has room for.
  - Link-fed rule: an input fed by a link never requests haulers, and the hub does not tidy away an output a link draws from. Links take only items not already promised to a hauler, before dispatch each tick.
  - Nothing is lost:
    - Removing a link returns what was on it to the source's output (to the hub if the source is the hub).
    - Demolishing either end sends it to the hub.
    - If the destination's recipe changes, items arriving for an input it no longer has go to its output, on offer.
  - Logistics overlay (L): an arc per source, destination and item that haulers are carrying, in the item's colour and brighter at the destination end, plus a stalk over each input asking with nothing coming.
  - Link tool (4): drag from one building to another, or click one and then the other. The route previews in orange, or red with the reason. The demolish tool and Delete remove links; clicking a link selects it.
  - Result on the M2 chain: after 6 minutes on haulers, putting the four ore and plate flows on conveyors leaves one of six haulers busy. Ten minutes later the roads have faded to under 40% of what they were (`tests/m4.test.ts`, `npm run shots -- m4-fading`).
- **Traffic rewrite to the architecture doc's three layers** (`src/sim/drive.ts`, numbers in `DRIVE`). The old avoidance, its back-off and patience timers, and `AVOID` are gone. (M3.5)
  - Layer 1: standing haulers are stamped as 1.6 m discs onto a per-tick overlay. Routes go round them, and string-pulling now respects the overlay too; before, it pulled routes straight back through. A moving hauler that sees one on its route ahead replans, at most once a second.
  - Layer 2: every tick, 11 curvatures, forward and back, each swept with the real 1.8 × 1.2 m outline. With someone to give way to, each arc is also judged at about a third of the speed, braking included, so it can slow and pass behind instead of swerving.
  - Layer 3: priority is narrow, then loaded, then lower id. Only same-way traffic (within about 25°) uses leader and follower, and which one leads is judged along their shared direction, so exactly one of a pair leads. The 45° crossing used to lock the two side by side. The one with right of way keeps clear of where the other is now, for as far as it takes to stop.
  - Haulers already touching may move apart or along, never further in. The old rule ignored each other once touching, which let them drive through.
  - Kerbside docks: a non-hub building has one lane. The hauler pulls up alongside it after a 4 m straight run-in, from whichever end costs least in distance plus turning, and the corner onto the run-in is rounded. Making every dock one-way was tried and was worse (30 parts against 36).
  - Leaving with the way behind: if there is room, the hauler pulls forward and loops round instead of a three-point turn. It loops the long way if the short side is a wall.
  - Parking is back to pivot-and-reverse, as approved at the M2 review: stop 2.6 m straight out from the bay (every other bay 4.3 m, so neighbours can turn at the same time), turn on the spot to face out, back straight in. The quarter-circle reverse kept circling.
  - Trees and rocks are padded by 0.7 m on the nav grid (was 0.3). Routes threaded 1 m gaps between a tree and a building, and haulers wedged in them. A hauler stuck 2 s may clip ground cells for 0.75 m to get out.
  - Loop guard: no headway along the path for 6 s means turn on the spot to face the way. A hauler that keeps missing the end of a leg replans after 5 s, and after 10 s within 2.2 m counts as arrived.
  - Results are in "Questions for design review". Encounters all pass and are now tests (`tests/encounters.test.ts`); throughput does not meet the target.
- **Haulers are solid** (Emily: "they drive through buildings and other haulers sometimes"). Back-off, patience and dock-queue rules below were replaced in M3.5:
  - Buildings, trees and cliffs: a hauler's centre never enters a footprint plus 0.6 m. A step that would is pushed back to the edge, so it slides along the wall.
  - Other haulers: a step that would bring two outlines (1.8 × 1.2 m) into contact is refused. Collisions are checked against where the other is and where it is heading this tick, and also when turning on the spot.
  - When stuck behind another hauler, it backs off: after 1 s if the other is standing still, after 3 s if both are moving and it is the higher-numbered one.
  - The guarantee against deadlock is headway along the path. With none for 12 s it backs right off and plans again, or turns on the spot if it was circling. After 24 s, and only if other haulers are what holds it, it squeezes past (drives through) for 2.5 s, and stays ghosted until clear. Waiting in a dock queue (within 9 m of the spot) doesn't count.
  - Results: no hauler inside a building, and no touching outside a squeeze, in either test scenario. Squeezes are about 2.5 per hauler per 10 minutes on the M2 chain (about 1% of hauler time), and about 4.5 in the 30-hauler gap jam. Worst wait: about 45 s.
  - Building docks have two lanes 1.8 m apart. While one is being worked, the next hauler for it waits 3 m back so the first can back out.
  - **Cost**: the six-hauler M2 chain now makes about 100 parts in 30 minutes, against about 180 when haulers could pass through each other. More haulers make it slower, not faster (12: about 97; 20: about 82), because the docks become the bottleneck. Road thresholds were lowered (track 8, road 26) so a busy route still paves within about 3 minutes at the lower traffic. (M2.5)
- **Heads turn** (`src/render/head.ts`, numbers in `HEAD`). The head is its own mesh on the neck, and eyes and visor turn with it.
  - It looks into bends before the body turns (up to 40°), and at the building when within 4 m of its dock or while loading.
  - It swivels 180° to face where it is going on a long reverse: at least 3 m of a parking leg left, or more than 2 s of reversing. It faces forward again once driving forward or parked. Never more than one turn round per 2 s.
  - On the busy M2 chain that is about one turn round per hauler every two minutes; short shunts don't trigger it. (M2.5)
- **Haulers drive like wheeled vehicles** (`drive()` in `src/sim/haul.ts`, numbers in `HAULER`), at Emily's request:
  - Heading changes only while moving, never tighter than a 1.8 m turning radius. Paths are followed by pure pursuit (lookahead 1.4 m plus 0.35 s of travel).
  - They slow for curves (4.5 m/s² sideways), and to 2 m/s through bends tighter than they can turn.
  - **Shunt**: when the way on is behind and inside the turning circle, or a turn would run into something, the hauler stops, backs up with opposite lock for up to 3 s, then drives on. This is how they back out of docks. With another hauler right behind, it swings round the long way instead.
  - **Pivot**: turning on the spot is the last resort, only when walled in ahead and behind. In the M2 chain that is about 0.5% of driving time.
  - A dock spot inside the turning circle counts as reached within 0.9 m.
  - **Parking**: run along in front of the row, stop 2.6 m out and 2.6 m to one side of the bay, then reverse in along a quarter circle. The heading squares up on arrival if within 20°.
  - Paths now keep the start as waypoint 0, and reversing legs are marked by index (`revFrom`). Save version is 4 (5 since M4).
  - **Cost**: the six-hauler M2 chain makes about 51 parts in 10 minutes (77 before) and about 180 in 30 (about 250 before). Turning circles and three-point turns at docks take time. (M2.5)
- **Eye expressions**, the set Emily asked for (`src/render/expressions.ts`, numbers in `FACE`):
  - neutral `▮ ▮` while driving, with a short blink every 3–6 s per hauler;
  - excited `^ ^` for 1.2 s when a parked hauler gets a job;
  - sleepy `◡ ◡` (a ")" turned on its side, like closed lids), dimmed, once parked for 1.5 s;
  - frustrated `> <` once a hauler on the road has made less than 0.75 m of headway in 1.5 s (jam or queue), or while squeezing past others; held 0.4 s so it doesn't flicker. On the quiet M2 chain that is about 7% of hauler time, nearly all of it queueing at the single-lane extractor docks.

  The style guide's other expressions (look into turns, look at the tray, squint on delivery, glance at a bot giving way, dim amber when a destination is unreachable) are not done. A scenario called `faces` lines up one of each for screenshots (`npm run shots -- faces`). (M2.5)
- **Scenario menu and controls card** in the top-left panel (H toggles the card). A host page can set `window.__FACTORY__ = { scenario, edgeScroll }` before loading the bundle, since an embedded page has no query string; the playable page uses that, with edge-scroll off. (M3)
- **Wear** (`src/sim/ground.ts`, numbers in `WEAR`): a passing hauler adds wear equal to the distance driven, spread over about 2.5 m across. Track at 10 (back to grass below 5), road at 34 (back to track below 20), capped at 60. Half-lives 150 / 210 / 300 s for grass / track / road. On the M2 chain, tracks show within a minute and road within 2–3 minutes; after the buildings go, road drops to track in about 9 minutes and is grass again after about 16. (M3)
- **Ground state is saved**: wear, level and crowd are typed arrays in `WorldState.ground`, serialised as base64. Save version is now 3. (M3)
- **Path cost per metre** = 1 / road speed (1, 1.25, 1.6) + 3 × crowd above comfortable + slope term. The A* heuristic is scaled by 1/1.6 so it stays admissible; string-pulling uses the same costs, so smoothing doesn't pull a path off a road. (M3)
- **Crowd field**: every 10 ticks, each non-parked hauler adds to its 3 × 3 cells, with exponential smoothing (time constant 6 s). Above 0.7, speed is divided by 1 + 0.5 × the excess. (M3)
- **Local avoidance** (`AVOID`): haulers are 0.8 m discs. A hauler follows the one ahead at its speed with a 0.6 m gap. Bots bound for the same dock spot queue, nearest first. Oncoming bots both steer right, crossing bots give way to the one on the right, and a stopped bot is steered round. Dodging never moves a bot into a blocked cell. Overlapping bots are nudged apart. (M3)
- **Deadlock breaker**: a hauler that makes no progress for 4 s squeezes past moving or held-up bots for 2.5 s, but still waits for bots that are loading and keeps its place in a dock queue. In the worst stress run (36 haulers on the M2 chain, 30 minutes) no hauler with a job went more than about 12 s without moving. (M3)
- **Hub tidying rule from the M2 review** adopted. Items that nothing consumes are taken once 4 are waiting, so end products travel in full loads. On the M2 chain over 10 minutes, with roads: 223 trips and 77 parts (extractor → hub 32, hub → smelter 20), against 229 trips and 74 parts under the old rule (45 and 25). (M2.5)
- **Sized for the bigger rover**: nav clearance 0.6 → 0.8 m. Dock lanes are 1.8 m apart (one lane on extractor and smelter docks would not fit two), and each hauler takes the lane fewest others are heading for. Parking is seven bays at 1.7 m in front, five down each side, then overflow rows behind the hub. Through-traffic pays +3 per metre to cross the parking rows, which stopped paths running between parked rovers. (M2.5)
- **Traffic overlay** (T): ground turns flat grey; tracks and roads darken; crowding goes hazard yellow, then fault red. Each hauler's remaining route is drawn as an orange line. (M3)
- **Road look**: tracks are bare dirt; roads are packed dark gravel (palette `road`) with a ragged, grown edge and faint ruts; no painted edge marks. (M3)
- **New debug command** `debugStock` (adds to hub stock), used by the `m3-gap` scenario. (M3)
- **Dispatcher rules** (`src/sim/haul.ts`, numbers in `DISPATCH`): a consumer asks once it is 4 or more short of full, or immediately if it can't start a craft. Producer outputs are offered first; the hub's stock only if no producer has enough. Offers smaller than a full load are used only for a consumer that is starving. (Hub tidying superseded in M2.5, above.) (M2)
- **Trip estimate is straight-line**; exact paths are computed only on assignment, and synchronously (no per-tick path budget yet). Measured about 0.2 ms per tick with 100 haulers and 56 buildings, so the queue can wait until a profile asks for it. (M2)
- **Path smoothing**: greedy forward string-pulling with 0.35 m side clearance, and a shortcut is refused if it costs more than 5% over the cell path (so it won't cut over a hill the A* went round). Footprints are inflated by 0.6 m on the nav grid. (M2)
- **Dock reachability rule**: a placement is refused if any dock, its own included, would no longer connect to the hub's dock. Checked with a flood fill of the hypothetical grid, about 1–2 ms, on every ghost move. Reasons read e.g. "Cuts off the smelter from the hub." (M2)
- **Docks have lanes**: haulers stop at one of several spots across a dock (five at the hub). Haulers drive to a point out from their bay, turn, and reverse in. (M2; spacing revised in M2.5)
- **Placing a building re-routes haulers** whose remaining path it blocks. A hauler caught inside a new footprint drives out from the nearest free cell. (M2)
- **Plateau cliffs widened** to 4.5–6 m horizontal, so cliff faces catch light and read as rock rather than black gashes. Still impassable (slope above 0.6). (M2)
- **Accent stripe on production buildings is logistics orange**, placed as a band around the hull. Read as "this is where goods come and go". (M1)
- **Furnace mouth glow is a warm `#FFA860`**, added to the palette as light rather than paint, so it is not an accent colour. (M1)
- **Lamp is off when working or idle**; amber blinking (starved) and amber steady (blocked) as per the status table. The ok-green is used only in the UI panel. (M1)
- **Recipe change**: inbound hauler jobs are cancelled (same path as demolish); inputs that no longer apply, and the inputs of an interrupted craft, move to the output buffer as leftovers on offer, so nothing is lost. (M1)
- **Extractor placement**: its centre must lie on a deposit. (M1)
- **Buffer sizes** (in `src/data/buildings.ts`): inputs hold 4 crafts' worth of each ingredient; outputs hold 8 (extractor) or 6. (M1)
- **Commands from the UI apply immediately at the tick boundary** (so building works while paused), and are logged with their tick. `submit()` queues for the next tick instead; tests use either. (M1)
- **Snapping**: to the nearest neighbour's rotation (or a quarter turn of it) within 12°, then to its edges, centre line, or just clear of its dock, within 0.8 m; otherwise rotation snaps to 15°. Shift disables. Arm's-reach-of-socket snapping waits for sockets (M4). (M1)
- **Generator and pylon are in the data but not in the build bar** until M5. (M1)
- **Map coordinates run 0..256** on X and Z rather than being centred, which keeps grid maths simple. (M0)
- **Map**: hand-placed deposits and three plateaus, each with cliffs on most sides and one ramp; gentle value-noise ground, flattened around the hub and settling to a base level at the map edge, where a flat skirt continues to the fog. (M0)
- **Screenshot script uses the globally installed Playwright**, not a project dependency. (M0)

## Questions for design review

Taste-heavy or foundational questions. State the provisional choice you went
with so work is not blocked.

- **Power numbers and feel.** (M5) Provisional, open to change:
  - Demand: extractor 4, smelter 5, fabricator 6; conveyor 2 and arm 1 while carrying. Supply: hub 30. The hub covers the M2 chain but not its conveyors as well. The design doc gives only the generator's 20.
  - Is "Unpowered beats every other status" right? It hides "Starved" on a building that has neither.
  - A brownout is only shown by dimmer, flickering windows, which is hard to see from a distance. Something on the lamp, or slower smoke, might read better.
  - Wires run straight between insulator posts and can pass over or through a building between them.
- **Haulers jam when many docks face the same short stretch.** In a test layout (eight smelters in a row behind the hub, 12 haulers) all of them knotted at one end within a few minutes. This is the M3.5 traffic problem; the power screenshots feed buildings by hand instead. (M5)
- **How should links look and be chosen?** (M4) Provisional choices, open to change:
  - conveyors are dark box-frame belts on single posts, with orange housings where they meet a building;
  - an arm is a pedestal with two limbs (one hull white, one logistics orange);
  - the tool picks arm or conveyor by distance;
  - the route can't be bent by hand yet;
  - the logistics overlay is 1 px lines, like the traffic overlay's routes, and may be too faint.
- **Should conveyors pass over buildings?** At the moment they route round them. Over the top would need tall supports or high tiers. (M4)
- **M3.5 acceptance: closer, not all met.** The M2 chain is chaotic: nudging the starting headings by a thousandth of a radian swings one run by ±10 parts. So these are means over 16 runs (8 for twelve haulers).
  - `npm run encounters`: all 12 cases arrive with no squeezes, all within 1.5× of driving alone (three against three 1.2×). Met.
  - Six haulers on the M2 chain:

    | | now | first pass | target |
    |---|---|---|---|
    | parts in 10 min | 42 | 33 | about 50 |
    | stopped | 7.6% | 11% | < 5% |
    | shunting | 10.5% | 13% | < 8% |
    | worst stall | 9 s | 12 s | ≤ 10 s |

    So the stall target is met; stopped, shunting and output are not yet.
  - Twelve haulers make 46 parts against 42 for six. Met.
  - With the same driving but haulers passing through each other, six make about 53 with 2% stopped and 8% shunting. What's left is the cost of being solid, mostly around docks.
  - The latest changes, from measuring where that time goes, are under "Traffic, second pass" above.
  - What I would try next: a holding point beside each dock for a hauler whose lane is taken (architecture doc, layer 1); one-way flow around the hub; and giving the M2 chain's tight smelter–extractor cluster a look as a layout. Two of its docks are within a few metres of each other.

- **Docks are now the bottleneck**, and adding haulers makes it worse. That is arguably the game working: a busy dock is what links are for (M4). But the cheapest improvement would be docking the way trucks do: reversing onto the dock, so they leave forwards without a three-point turn in front of the queue. (M2.5)
- **Docks and turning**: haulers arrive at a dock facing the building and mostly have to back out. Real yards have trucks reverse onto the dock instead, which would read well and save a shunt on the way out. Worth doing? (M2.5)
- **Is the road too loud?** Packed gravel in the palette's `road` grey is the darkest large area on screen once a route is busy (see `m3-roads`). A lighter, browner road would sit back more. (M3)
- **How fast should roads fade?** Currently about 9 minutes from road to track, and about 16 to grass, after a route is abandoned. Faster would make rerouting feel more responsive; slower makes the ground feel more historical. (M3)
- **Jams resolve by squeezing**: after 4 s stuck, rovers drive through each other for a moment. It reads as a jam and never locks up, but the overlap is visible. A proper fix is lanes and signals, later. Acceptable for "soft first"? (M3)
- **Roads pay off**: the six-hauler M2 chain now makes about 77 parts in 10 minutes (65 before roads), and about 250 in 30 minutes, because routes speed up as they pave. (M3)
- **Signal colours in the overlay**: crowding uses hazard yellow and fault red, and routes use logistics orange. That is an overlay, not paint, but it is still a use of the signal colours. (M3)
- *M2 questions (tidying, pressure, parking manoeuvre, roof bins) were answered in the roadmap's M2.5 section.*
- Should production buildings carry the orange logistics stripe, or something neutral? Provisional: orange band. (M1)
- Hub storage is shown as six open bins on the hub's roof, one per item, up to 12 items visible each. Is that the right way to make the hub's stock legible? (M1)

## Known rough edges

Things that work but are not good yet.

- In heavy jams, rovers still squeeze through each other after 10 s stopped with others about, for 2 s. It is rare on the M2 chain (under 0.5% of road time with six) but visible in the 30-hauler gap jam. (M3.5)
- A selected link isn't highlighted in the scene, only shown in the panel. (M4)
- Belts don't animate; only the items on them move. (M4)
- Haulers queueing for a dock wait on the road behind the one working it, not at a holding point beside the apron. (M3.5)
- Haulers queueing at a busy dock for more than 1.5 s also look frustrated; it is the same "held up by others" signal as a jam. (M2.5)
- Bots steering round each other can still clip the corner of a building's clearance zone (not the building itself). (M3)
- No way to select a hauler or see its job; the info bar only counts busy haulers. (M2)
- Smoke puffs are plain grey spheres. (M2)
- Cliff faces are rendered from the 1 m heightfield and show some stair-stepping in colour along their edges. (M0)
- Each building is a separate group of a few meshes; fine at this scale, will want merging or instancing nearer 200 buildings. (M1)

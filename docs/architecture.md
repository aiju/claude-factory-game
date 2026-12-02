# Architecture

Items marked **decided** are settled. Items marked *suggested* are a starting
point the implementer may change, with a line in `notes.md`.

## Stack

TypeScript (strict), Vite, three.js, Vitest. UI is plain DOM and CSS over the
canvas, no framework until it hurts. No asset pipeline: geometry is built in
code.

## Hard rules (decided)

1. **Sim and view are separate.** `src/sim/` is pure logic: no three.js, no
   DOM, no wall-clock time, no `Math.random`. It runs headless in tests.
2. **The sim changes only through commands** (place building, create link,
   demolish, set recipe, …). Tools build commands; the sim validates and
   applies them. This is what makes tests, saves and replays cheap.
3. **Fixed tick.** 30 ticks per second, fixed `dt`. The renderer interpolates
   between ticks. Game speed runs more ticks per frame.
4. **Reproducible.** Same commands on the same ticks give the same state on
   the same machine: seeded RNG, stable iteration order. Cross-machine
   bit-exactness is not a goal.
5. **State is plain data** that serialises to versioned JSON. No class
   instances with hidden state, no references into the renderer.
6. **Content is data.** Items, recipes, buildings, link types and tunables
   live in `src/data/`. Adding a recipe should not touch sim code.
7. **The renderer only reads.** It never mutates sim state.

## Layout (suggested)

```
src/
  data/      items, recipes, buildings, link types, tunables, the map
  sim/       world state, tick, commands
    terrain  heightfield, deposits
    build    footprints, placement validation, spatial index
    prod     recipes, buffers, building state
    nav      nav grid, pathfinding, wear and roads, congestion
    haul     haulers, dispatcher
    links    continuous and batch links
    power    networks, brownout
  render/    scene, camera rig, terrain, model kit, instanced items and bots
  input/     camera controls, picking, tools (place, link, demolish, select)
  ui/        build bar, selection panel, overlays, time controls
  main.ts    wiring and the frame loop
tests/       headless scenarios
```

## Space

- Metres, Y up, ground on XZ. Map 256 × 256 m.
- Terrain: heightfield sampled at 1 m, bilinear interpolation.
- Buildings: continuous position and rotation; footprints are oriented
  rectangles; overlap tested exactly (OBB), found via a spatial hash.

## Chosen approaches

### Navigation (decided: hidden grid)

The world feels gridless; navigation is not. A **1 m nav grid** underlies
everything bots do. It was chosen over a navmesh because obstacles change
constantly, and because wear, roads and congestion all want a per-cell field
anyway.

- Cells are blocked by building footprints (inflated by the bot radius),
  pylons and cliffs. Re-rasterise locally when something is placed or removed.
- Path cost per cell = distance ÷ road speed multiplier, plus a slope penalty,
  plus a congestion penalty. 8-connected, no corner cutting.
- *Suggested:* A* per trip with a per-tick budget and a request queue; smooth
  the result (string-pulling) so bots travel in straight lines and arcs, not
  staircases. If many bots share destinations, per-dock flow fields are a
  reasonable optimisation later.
- Bots move in continuous space along the smoothed path with simple local
  avoidance. They must never visibly snap to cells.

### Wear and roads (decided)

- A float `wear` per nav cell. A bot adds wear to the cells it crosses; all
  wear decays exponentially (half-life of a few minutes, slower once paved).
- Road level per cell from thresholds with hysteresis: none, track, road.
  Level sets the speed multiplier used by both movement and path cost.
- Rendering reads the wear field as a texture and blends the ground material,
  so roads look organic and cost nothing in geometry.
- The later road graph (lanes, signals) will be derived from this field; do
  not design it yet, but keep the field accessible.

### Congestion (decided: soft first)

- Track bot density per cell (smoothed over time). Speed falls off above a
  comfortable density; path cost rises with it.

### Hauler movement and traffic (decided; replaces the first attempt)

Haulers are solid, wheeled vehicles: they cannot turn tighter than their
turning circle and cannot overlap each other or buildings. The first attempt
steered round other haulers by nudging the pursuit angle and capping speed,
then relied on timers (back off after 1 s, 3 s, 12 s; drive through after
24 s) when that failed. It fails often: see `npm run encounters`. The
structural reasons, which the replacement must remove rather than patch:

- A steering nudge fights path-following, which pulls straight back to the
  line. They settle at a sideways offset smaller than a hauler is wide, so a
  hauler standing on the path is never passed, even on open ground.
- Both parties to a meeting are slowed to a stop by the same rule, so nobody
  goes first.
- Conflicts are judged with 0.8 m discs and a 1.5 m "lane", against a body
  1.2 m wide, so haulers that would pass cleanly are treated as blocked.
- Standing haulers (loading, queueing, parked) are invisible to route
  planning, and routes run straight across other buildings' docks, which is
  exactly where haulers stand and reverse.

The replacement has three layers, each doing one job:

1. **Plan round what is standing.** A hauler that will stand for a second or
   more (loading, unloading, queued, parked) is an obstacle to route planning,
   stamped as a disc into a per-tick overlay on the nav grid. A moving hauler
   that sees one on its path ahead replans at once (rate-limited), instead of
   driving up to it. Other buildings' dock aprons carry a path cost, like the
   hub's parking rows, so through-traffic keeps off them. Queueing haulers
   wait at a holding point beside the apron, not in the approach.

2. **Choose a driveable arc, every tick.** Replace the steering nudge, the
   speed caps, the wall probes and the step-refusal with one mechanism. From
   the current pose, consider a fan of curvatures within the turning circle
   (about eleven) at a few speeds. Roll each forward for the distance needed
   to stop plus a margin, sweeping the hauler's real outline (1.8 × 1.2 m plus
   a small margin). Discard any that touches something solid or another
   hauler's predicted outline (others move at constant speed along their
   heading, or stand). Of the rest, take the one that ends nearest the
   pursuit point further along the path, with a small preference for holding
   the current curvature and, when someone is oncoming, for the right-hand
   side. If no forward arc is free, stop; if still stopped after a moment,
   consider reverse arcs the same way. Shunting is then just "the best arc
   happens to be a reverse one", not a separate state with its own timers.
   Turning on the spot remains only for a hauler boxed in on all sides.

3. **Decide who goes first.** In any pair, one has priority: the one already
   in a narrow place, else the loaded one, else the lower id. The other
   treats the first's predicted path as solid with a wider margin; the first
   ignores the other except for actual contact. Exactly one of them yields.

Driving through another hauler (the squeeze) stays as the last resort but
should be vanishingly rare, and is counted. Single-lane gaps where two cannot
pass are the job of signals later; until then priority plus backing out along
the path just driven is enough.

Acceptance, all measured by scripts in the repo:

- `npm run encounters`: every case arrives, none squeezes, none takes more
  than 1.5× the time of driving alone (three against three: 2×).
- `npm run traffic` on the M2 chain with six haulers: stopped under 5% of
  road time, shunting under 8%, no stall over 10 s, and close to the output
  wheeled haulers had while they could still pass through each other (about
  50 parts in 10 minutes; it is 30 now).
- Twelve haulers make at least as many parts as six.

**Reviewed after the rewrite.** The three layers are in (`src/sim/drive.ts`)
and every encounter case passes. At the fleet the game starts with (six), solid
haulers deliver 92% of what haulers that pass through each other would; the
remaining gap is inside measurement noise. Beyond that the small test yard
saturates: output levels off near 50 parts however many haulers are added,
because every phase of a job (cruising, the last 8 m into a dock, the first
8 m out) slows as the yard fills. It levels off; it does not collapse. Some
plateau is the pressure the design wants, but most of this one is avoidable:
see the measurement below.

**Where the loss is (measured).** Letting haulers pass through each other
only in one kind of place shows where solid haulers lose output. Parts in 10
minutes:

| | Solid | Pass-through on the road only | Pass-through within 8 m of docks only | Pass-through everywhere |
|---|---|---|---|---|
| M2 chain, 12 haulers | 46 | 54 | 76 | 68 |
| M2 chain, 20 haulers | 52 | 40 | 76 | 80 |
| 3 m gap, 30 haulers | 20 | 92 | 46 | 156 |

In a yard, essentially all of the loss is haulers getting in each other's way
within a few metres of docks; the open road costs nothing measurable. At a
narrow gap it is the gap. So the loss sits in small shared spaces, which is
a scheduling problem, and steering rules are the wrong tool for it. (The
pass-through figures are an upper bound: two haulers cannot really use one
lane at once.)

**A planner for shared spaces (decided).** Not for open ground, where the
arc layer is enough. The hub's forecourt and single-lane gaps each get a
zone controller (ordinary docks do not): see "Zone controllers" below. Three cheaper
things were tried first and did not help, so do not repeat them: parking away
from the hub's front, having the dispatcher prefer haulers already out, and
capping how many haulers are *sent* to one dock. None schedules movement
inside the zone, which is where the loss is.

A general space-and-time planner for all movement (cooperative pathfinding
with a reservation table) would also cover these cases. It is not chosen for
now: the measurement says it would gain nothing on the open road, it needs
haulers to keep to timed paths, and it is a much larger rewrite. Revisit if
zone controllers leave a large gap.

Secondary, same piece of code: routes are planned for a point and followed by
a vehicle. Plan with clearance for the body (about 1 m from footprints), and
round each corner of the smoothed path to the turning radius, so the path
itself can be driven without cutting corners into walls.

### Zone controllers (decided)

A zone is a small shared space that haulers do not negotiate in. Inside it
they follow fixed tracks; a controller decides who is inside; everyone else
waits in a queue outside. Think of a filling station, or a level crossing.

**Tracks.** A track is a fixed, drivable line through the zone (straights
and arcs no tighter than the turning circle), computed when the zone is
made, not found by steering. It runs gate → stand(s) → gate. A stand is
where a hauler stops to load or unload. One hauler per track segment.

**Flow.** A zone has a current direction. Every hauler inside travels that
way, on parallel tracks, so nobody meets head-on and nobody has to back out.
The direction may flip only when the zone is empty.

**Admission.** A hauler bound for a zone drives to the queue at the gate it
would enter by and asks. It is let in when a track in the current direction
is free as far as a free stand (or, with no stands, right through). With
several free, it takes the one nearest the building, and the stand furthest
along. Its whole run to the stand is claimed at once and released behind it
as its tail clears, so a second hauler may follow it in. After working it
runs out to the exit gate without asking again: the way out was part of the
claim.

**Turns.** While haulers are queued at both ends, the direction flips after
a fixed number of admissions (start with four) or when the favoured queue is
empty, whichever comes first; the zone drains, then the other end goes.

**Queues.** Each gate has a queue line: single file, beyond the end of the
tracks, set one lane further out from the building than the outermost track,
so haulers leaving by that gate pass inside it. A queued hauler is not stuck
and must say so (a field on the hauler), so that reports and the eyes can
tell queueing from stalling.

**Right of way.** A hauler on a track has right of way over everything that
is not. Zone ground costs enough in route planning that nothing passes
through a zone it is not visiting. Inside, haulers follow the track and only
watch for actual contact.

**Where zones go (revised after the first build).** Two kinds, not three.

- **Hub forecourt.** The hub's three rows as tracks, two stands in series on
  each. This is the bottleneck in every layout where docks have room: with
  twelve haulers, letting them pass through each other at the hub alone
  recovers 261 of a possible 281 crafts in the open scene, and 70 of 78
  parts in a roomy chain. Parking must not share ground with the tracks
  (today a hauler turning into a front bay does it on the first row); where
  the bays go instead is to be settled by measurement.
- **Gap**, found from the nav grid whenever buildings change: a stretch
  where the free width is under two haulers plus margin (about 3.2 m) and
  which has exactly two mouths. One track down the middle, no stands, gates
  at the mouths, queues to the right of each mouth. A narrow region with any
  other number of mouths admits one hauler at a time. Routes that cross a
  gap are split into: to the queue, through on the track, onwards.

**No zones at ordinary building docks (decided; the first design was
wrong).** It assumed every dock has room for its own tracks, gates and
queues. Where docks have that room there is almost nothing to gain (190
against 197 with zones on; at most a few parts by pass-through). Where
haulers do obstruct each other, in a courtyard shared by several docks, the
zones overlap and lock. Ordinary docks keep the kerbside docking from M3.5.
The dock-zone code stays switched off and should be deleted once the hub
zone no longer needs it for reference.

**Shared courtyards are a layout matter, not a traffic one.** A courtyard
about 15 m across serving four docks levels off near 50 parts however it is
managed: capping how many haulers work in it at once (three to eight) made
no consistent difference, as capping per dock had not. Nothing is refused
and no controller is added. What the game owes the player is to make it
visible: see "Cramped docks" in `design.md`. Note that power's 12 m reach
pulls buildings together, and pylons are what let the player spread out.

**State.** What a hauler is doing in a zone (which zone, track, direction,
how far, or its place in a queue) is stored on the hauler; controllers are
rebuilt from that on load. Zones themselves are derived from buildings and
the nav grid.

**Build order.** The hub forecourt, then gaps. Draw nothing new yet;
markings and signals are a later visual pass.

**Acceptance** (`npm run traffic`, ten minutes; queueing is not stalling).
Targets sit about halfway between today and what passing through at the hub
alone gives, because two real haulers cannot share a stand:

| | Now | Target | Pass-through at the hub only |
|---|---|---|---|
| `m36-open`, 12 haulers (crafts) | 201 | at least 230 | 261 |
| `m36-roomy`, 12 haulers (parts) | 52 | at least 60 | 70 |
| `m36-roomy`, 20 haulers (parts) | 54 | at least 64 | 76 |
| `m2` (the cramped chain), 6 / 12 / 20 | 46 / 46 / 52 | no fewer | — |

- No hauler stalled (stopped, not queued, not working) for over 10 s, and no
  squeezes, in any of those.
- The encounter tests still pass.
- Then, with gaps: thirty haulers through the 3 m gap make at least 60 parts
  (20 now).
- Report how often one hub track can take a hauler. If the hub is short of
  capacity rather than badly ordered, say so; more stands is then the fix.

**Assumptions still to test, on the hub zone:** that a flipping direction
beats a fixed one-way zone; that queues one lane out do not obstruct the
gate; that the "near enough" rule and the licence to clip trees can go once
tracks exist. If targets are missed, report which failed rather than adding
exceptions.

**What the earlier targets got wrong.** They were set against haulers
passing through each other near *all* docks on the cramped chain (76
parts). That bound is not reachable by solid haulers in that courtyard, so
it was never a fair target.

### Dispatch (decided)

As described in `design.md`: a periodic pass (*suggested:* every 10 ticks)
that sorts requests, greedily assigns the cheapest offer-and-hauler pair using
a distance estimate, and reserves both ends. Exact paths are computed only on
assignment. Reservations must be released on every failure path (building
demolished, path not found).

### Links

- **Continuous** (decided): a link is a 1D queue over a path of known length.
  Items have a position along it, a speed and a minimum spacing. It pulls from
  the source buffer when its entry is clear and pushes into the destination
  when the head arrives and there is room; otherwise it backs up. An arm is
  the same thing with near-zero length and a cycle time. *Suggested:* store
  gaps between items so a moving belt is O(1) per tick.
- **Batch**: vehicles on a line between two terminals with load and unload
  dwell. Design it when we get there.
- **Routing** is geometry, done at creation: path from socket to socket via
  optional waypoints, height tier chosen to clear what it crosses, pylons at
  regular spacing where the ground is free. The sim stores the result; it does
  not re-route.

### Power (decided)

Union-find over a proximity graph (building-to-building and pylon ranges),
rebuilt when things are placed or removed. Per network: satisfaction =
min(1, supply ÷ demand), applied as a speed factor to consumers.

## Rendering notes

- Instanced meshes for anything numerous: items, haulers, pylons, conveyor
  segments.
- A small **model kit** in `render/`: helpers for bevelled boxes, cylinders
  and so on, taking palette roles rather than raw colours. Building meshes are
  composed from it, following `visual-style.md`.
- Palette lives in one module. No colour literals elsewhere.

## Targets

Smooth at 60 fps on a mid-range laptop with about 200 buildings, 500 haulers
and 5,000 items on links. Not a constraint to optimise for early; a reason to
avoid per-entity objects and per-item meshes from the start.

## Testing and review

- Headless scenario tests for every sim feature: issue commands, run N ticks,
  assert on state. Example: extractor + smelter + hub, 3,000 ticks, plates in
  the hub, no leaked reservations.
- A screenshot script (fixed camera positions, headless browser) is very
  welcome: visual review by the design lead happens from screenshots.

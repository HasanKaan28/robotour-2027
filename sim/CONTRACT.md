# sim3d module contract (v1.2)

`sim3d.html` is the core. Four ES modules plug into it through one `ctx` object. Builders work only in their own files under `sim/` and **never edit `sim3d.html`**. If a hook is missing, ask the architect for a core change; do not patch around it.

v1.1 (integration): hard-brake option on `setCmd`, `setPowerCut`, speed cap 0 = hold, payload kind, `ctx.rngFor`, page modes and `ui.addPanel` mode tags, `#oztest` covers the modules, `mod=` and `direnc=` flags, harness and pathQuery details written down (marked **v1.1** below).

v1.2 (verification round 1): race team interventions (carry-back / restart, new `race:event` type `team_intervention`), `autonomy.resume()`, `harness.resetRun()`, `course.gnssClassAt()`, page seed in race reports, cleanup of race actors and drawings when leaving the course (marked **v1.2** below).

| Module | File | Owns |
| --- | --- | --- |
| course | `sim/course.js` | Stromovka 2026 course from `sim/data/course2026.json`: ground, paths, areas, trees, furniture, zones, routing graph data, ray/collision proxies, ground/surface/path queries |
| harness | `sim/harness.js` | 3D cables from `models/wiring.json`, catalog panel from `models/catalog.json`, electrical model from `models/power.json` (SoC, voltage sag, speed cap, brown-outs) |
| autonomy | `sim/autonomy.js` | Our robot stack: sensor/noise models (GNSS, IMU, odometry, lidar, camera lane model, sonar), EKF, route planning on the OSM graph, path following, obstacle avoidance, behaviours, arrival signal |
| race | `sim/race.js` | Referee and world actors: rounds, clock, QR entry, loading/unloading, keg events, pedestrians/cyclists/dogs/other robots, scoring, penalties, run log, replay, report, "Ek testler" scenario editor |

The core reads all module files with `import('./sim/<id>.js')`. Module files may import their own helpers from `sim/<id>/...` or `sim/lib/...`, and `three` / `three/addons/...` through the page import map (`three@0.187.0`). Prefer `ctx.THREE`: it is the same module instance.

## 1. Load order and life cycle

1. The core builds the scene, loads the GLB models, and runs the existing URL flags (`#teker`, `#sec`, `#gorunum`, `#sur&poz&oto&adim&fren`). `#oztest` then runs its core part (unchanged, comparable with older runs), restores the default layout, and **v1.1:** the modules load as usual and `#oztest` continues with a module part (section 7.2).
2. Modules load **sequentially in this fixed order: course, harness, autonomy, race**. Each import and each `init` is wrapped in its own try/catch:
   - a 404 (module not written yet) gives `status: 'missing'` and nothing else; the page works without it;
   - an exception in `init` gives `status: 'error'`, logged to the console;
   - on `file://` no import is tried (`status: 'file'`) and the yellow note says "… 3D modeller, otonom mod ve parkur için siteyi açın …".
3. After all modules: `window.__simReady = true`, `document.body.dataset.ready = JSON(status)`, event `ready`.
4. Then the headless flags run (section 9).

Every module exports:

```js
export async function init(ctx) { /* … */ return api; }   // required; api is stored as ctx.mods.<id>
export async function selfTest(ctx) { return { ok: true, /* … */ }; }   // optional; runs with #modtest, keep < 2 s
```

`api.report()` (optional, recommended) returns a JSON-safe object with `ok: boolean`, at most ~200 KB; the core puts it in the run report under the module id.

Cross-module access is **late-bound and nullable**: always call `ctx.mods.course?.surfaceAt(x, y)` at call time, never cache at init (later modules do not exist yet when an earlier one initialises). Every module must work when any other module is missing.

## 2. Frames and units

| Item | Convention |
| --- | --- |
| Scene/world | millimetres, **z up**. With the course active: x = east, y = north (local ENU), origin = the QR "Home" node (OSM 252419271, `course2026.json` `meta.frame.origin`). Scene mm = course metres × 1000. |
| Lat/lon | Only through `meta.frame`: `x_m = (lon − lon0) · m_per_deg_lon`, `y_m = (lat − lat0) · m_per_deg_lat`. The fake GNSS output and the QR `geo:lat,lon` decode must use these same constants (exposed as `ctx.mods.course.frame`). |
| Robot frame | x right, **y forward**, z up, origin = drive-axle centre on the ground (midpoint of the two front wheel contacts). Caster is at negative y. |
| Heading ψ (`pose().yaw`) | radians; **ψ = 0 faces +y (north); counter-clockwise positive** (left turn). Forward unit vector = (−sin ψ, cos ψ). Compass/GNSS course (deg, clockwise from north) = (−ψ·180/π) mod 360. ENU yaw (from +x, CCW) = ψ + π/2. |
| Dynamics API | SI: v m/s, ω rad/s (CCW +), a m/s², t s. Wheel speeds vL = v − ω·track/2, vR = v + ω·track/2. |
| Lengths in ctx geometry APIs | mm (rays, prims, footprints, poses, parts). |
| Data JSON | as written by the producers: course and realism in SI metres; wiring/catalog/power in mm, A, V, W, Wh. |
| GLB local frame | Blender frame in mm, Z up (the core converts glTF metres/Y-up). wiring.json `local` uses this frame. |
| UI | Turkish, decimal comma (`ctx.ui.fmt`), degrees for angles shown to users. |

## 3. `ctx` reference

```js
ctx = {
  version: 1,
  THREE, scene, renderer, camera, controls,      // three.js objects (camera: PerspectiveCamera, layers 0 + 1 overlay)
  flags,            // URLSearchParams of location.hash
  test,             // true when any test flag is present: never write user storage
  seed,             // uint32, from #seed=, default 20260919
  rng(k),           // -> () => [0,1); deterministic stream k, seeded from seed + k
  rngFor(seed, k),  // v1.1: the same hash for another seed (race batches pass a run seed; autonomy seeds its sensor noise from opts.seed)
  gauss(r),         // standard normal from an rng function
  bus, on(ev, fn) -> off(), off(ev, fn), emit(ev, data),
  clock, robot, ray, world, ui, store,
  fetchJSON(path),  // fetch relative to the page, cache 'no-cache', throws on HTTP error
  mods: {},         // { course, harness, autonomy, race } apis, filled as they load
  status,           // { <id>: { status: 'ok'|'missing'|'error'|'off'|'file', err?, ms? } }
  drive(on), isDriving(),   // drive mode = robot placed in the world and physics running
  markDirty(),      // request a render
  keep(res),        // mark a geometry/material/texture as shared (never disposed by the core)
  parts: { CAT, CBY, PD, GLB },   // catalogue rows, by key, parts.json docs, loaded GLBs ({status, root, box, size, ctr})
  units: { len: 'mm', mass: 'kg', time: 's', angle: 'rad' },
  publishReport(extra) -> report
}
window.__sim === ctx   // for devtools and headless probes
```

### 3.1 `ctx.clock`: fixed step, 50 Hz

```js
clock.hz = 50; clock.dt = 0.02          // s
clock.t, clock.n                         // simulated seconds, ticks since page load (never reset by the core)
clock.running                            // drive mode on and not paused
clock.pause(on = true); clock.paused
clock.setScale(k); clock.scale           // real-time multiplier for the interactive loop (0.05 to 500); the loop accumulates real frame time (≤ 1 s per frame), at most 60 ticks per frame
clock.reset()                            // t = n = 0 (race calls this at round start if it wants round time = clock.t)
clock.step(n, until?) -> ticksRun        // synchronous; turns drive mode on; no render, no DOM; stops early when until() is true
clock.runUntil(pred, maxTicks) -> ticksRun
```

The physics advances **only** in ticks. One tick:

1. `tick:pre`: world actors and referee timing (race: pedestrians move, schedule, QR/loading timers).
2. `tick:control`: **autonomy only**: sample sensors, update EKF, plan and call `robot.setCmd(v, ω)`.
3. Core physics: `stepDrive(0.02)` (accel limits, speed cap, e-stop coast, terrain steps, collisions, pose).
4. `tick:post`: harness (energy, SoC, sag, then `robot.setSpeedCap` for the next tick), then race (zones, arrival, off-path, polygon, collisions, scoring).

Within one phase, handlers run in module load order. Event payload: `{ t, dt, n }` (t = clock.t at the start of the tick for pre/control, at the end for post).

**Determinism**: same seed + same flags + same tick count must give the same report. In simulation logic use only `ctx.rng(k)`, `ctx.gauss`, and `ctx.clock.t`. Never use `Math.random`, `Date`, or `performance.now` there (rendering-only effects may). Do no DOM work inside tick handlers: update DOM from `frame` at ≤ 10 Hz.

RNG stream numbers (realism.json `rng`, base seed 20260919): 1 gnss, 2 imu, 3 odometry, 4 lidar, 5 camera, 6 sonar, 7 traffic, 8 course scatter, 9 race (scenario, referee), 10 harness, 11 autonomy planner/behaviour. Take extra streams from 20 upwards and document them in your module header.

### 3.2 `ctx.robot`

```js
robot.group                 // THREE.Group of the robot (matrixAutoUpdate false; children in robot frame, mm)
robot.baseGroup, robot.partsGroup   // rebuilt and DISPOSED by the core on every layout/base change: never add your objects here
robot.pose()  -> { x, y, z, yaw, pitch, roll }     // mm, rad (yaw = ψ), pitch/roll deg; truth, not an estimate
robot.setPose(x, y, yaw)    // teleport (turns drive mode on, zeroes v/ω/a, moves the follow camera)
robot.state() -> { t, v, w, a, vL, vR, pitch, roll, blocked, hit, estop, vmax, cmd, driving, payload, payloadKind, powerCut }
robot.setCmd(v, w, opt?)    // m/s, rad/s; overrides keyboard/joystick; limited by accel (UI acc m/s²), vmax, wmax = min(2.5, 2·vmax/track)
                            // v1.1 opt.decel (m/s²): brake path. While the command is below the current speed the robot slows at
                            // min(μ·g, max(UI acc, decel)) (motor braking of the board's speed loop; μ from env.surface or the panel)
robot.clearCmd()
robot.setSpeedCap(mps)      // harness: battery-limited top speed; Infinity = none. v1.1: 0 = the board holds zero speed
                            // (commands ignored, slows at UI acc, state().vmax = 0); no more 0.01 m/s creep
robot.setPowerCut(on)       // v1.1 harness: no motor power (board off, BMS cut-off, pack swap): coasts like an e-stop, no 'estop' event
robot.setEstop(on)          // motor power cut: commands ignored, robot coasts (decel = surface crr·g, else coast decel); emits 'estop'
robot.setCoastDecel(a)      // m/s², default 0.12 (estimate: about 6 m from 1.2 m/s, realism.json drive.estop_behaviour)
robot.setPayload(on, kind?) // keg/can parts (k 'barrel'|'can') shown + counted in mass/statics; runtime only, never saved; emits 'payload' {on, kind, t}
                            // v1.1 kind 'barrel'|'can': only that part; if the layout has none, its catalogue mass is counted at the
                            // other payload part's place (approximate, invisible). No kind = every payload part (old behaviour).
                            // Leaving drive mode restores the design view (all payload parts on).
robot.hasPayload(), robot.payloadKind()
robot.limits() -> { vmax, vmaxUser, acc, mu, track_m, wheelR_m, wmax }
robot.parts()               // live S.parts array: treat as READ-ONLY
robot.part(id), robot.partObject(id), robot.sensors(type?)   // type: 'lidar'|'cam'|'us'|'gnss'
robot.partMatrix(id, out?)  // Matrix4, part centre in robot frame (no scale)
robot.partWorld(id, out?)   // same in world (robot.matrix · partMatrix); valid at any time, no scene-graph update needed
robot.partLocalToRobot(id, local[3], out?, ctr?)   // GLB-local mm -> robot mm, the wiring.json 'layout' formula:
                            //   centre + R_ZXY · ((local − glbBboxCentre) ⊙ partSize / catalogSize); ctr = fallback bbox centre if the GLB is not loaded
robot.robotToWorld(v3), robot.worldToRobot(v3)      // in place
robot.base() -> { params (S.base), geom (GB), surfaces (BASE_BB), wheels: [L, R] Object3D, caster }
robot.statics() -> { M, G{x,y,z}, P, W, L, R, C, ins, tip{F,B,L,R}, driveShare, … }   // last computed
robot.massList(), robot.extents() -> { x0, x1, y0, y1, z0, z1 }   // robot-frame footprint box, mm
robot.colliders()           // self ray proxies (robot frame), rebuilt lazily after layout changes
```

Core physics notes: wheels are placed on `terrain(x, y)`; a step taller than ¼ wheel diameter blocks (`state().blocked`). Any footprint contact stops the motion (a robot overlapped by a moving actor stays blocked until the actor moves away): `state().hit` = obstacle name, plus a `collision` event on each new contact. The keyboard/joystick still drive when no `cmd` is set. Space (hard brake) overrides `cmd`, so a human can always stop the robot. Ending drive mode ("Sürüşü bitir") clears `cmd` and `estop` and emits `drive {on:false}`; modules must stop their runs on it.

### 3.3 `ctx.ray`: proxies only, never GLB meshes

Sensor rays and collisions use simple proxies (prims). **`THREE.Raycaster` against scene meshes is forbidden in any sensor or tick path.**

```js
ray.box(x, y, z, w, l, h, yaw, meta) -> prim     // centre mm, size mm, yaw rad about z
ray.cyl(x, y, z, d, h, meta) -> prim             // vertical cylinder: centre, diameter, height
ray.convex(planes[], boundingSphere[4], meta)    // planes [nx,ny,nz,d,…], inside = n·p ≤ d (e.g. ramps, building prisms)
ray.fromMatrix(k, matrix4, meta)                 // 'box'|'cyl' from a unit-shape matrix (meta.ax = cylinder axis 0|1|2)
ray.move(prim, x, y, z, yaw)                     // re-place a box/cyl (keeps size) and its fp (x, y, box yaw); use for moving actors
ray.index(prims, cellMm = 4000) -> { raycast, near, prims, bounds }   // uniform 2D grid for static prim sets
ray.cast(ox, oy, oz, dx, dy, dz, far, opt) -> hit | null
    // world mm, d unit; opt { near = 0, self = true, world = true, ground = true, skipUp = false, exclude: partId }
    // hit (SHARED object, copy what you keep): { d, x, y, z, nx, ny, nz, name, robot, src, pid, prim }
ray.scanPlanar(origin: Vector3, q: Quaternion, n, far, opt, ranges?: Float32Array(n), pts?: Float32Array(3n)) -> hitCount
    // rays in the sensor xy plane, angle i/n·2π from sensor +x, CCW; ranges mm, Infinity = no return
ray.test(prim, ox, oy, oz, dx, dy, dz, near, far) -> t | −1   (low level; normal in ray.last)
```

`meta`: `{ name, fp?, … }`. `name` is reported in hits and collisions in Turkish (e.g. `'ağaç'`, `'bank'`, `'yaya'`, `'robot: MRVK'`). `fp` is the prim's 2D collision footprint (below). A ray starting inside a prim does not hit it (front faces only). `skipUp` ignores surfaces whose world normal z ≥ 0.7 (ground-like); sonar uses it.

### 3.4 `ctx.world`: environment and obstacle sources

```js
world.testGroup                  // the built-in test course (ramp, curb, people, bench, 60 m grass); hidden while an env is active
world.setEnv(env | null)         // null = back to the test course
  env = { id, terrain(x, y) -> z mm, surface(x, y) -> { kind, mu, crr } | null, groundZ?: mm,
          view?: { far, fogNear, fogFar, maxDistance } }   // camera far plane / fog / orbit limit while active (mm)
world.env                        // active env or null
world.terrain(x, y), world.surfaceAt(x, y)
world.addSource(src) / removeSource(id) / sources()
  src = { id, enabled?: bool,
          raycast?(ox,oy,oz,dx,dy,dz,near,far,opt) -> { d, nx, ny, nz, name, prim? } | null,   // e.g. index.raycast
          prims?: [],              // small linear list (≤ ~100): rays when raycast is absent, collisions via each prim.fp when near/fps are absent
          near?(x, y, rMm) -> footprints[],   // e.g. index.near
          fps?: [] }               // small linear footprint list, used when near is absent
world.collides(X, Y, psi) -> name | ''
```

Footprint: `{ t: 'cyl', x, y, r, name }` or `{ t: 'box', x, y, w, l, yaw?, name }` (mm, rad). The core tests the robot's footprint box (20 sample points on its edge, plus "obstacle centre inside the robot box"). Only things the robot can physically hit get a footprint: trunks, benches, bins, lamp posts, bollards, walls, actors. **Not** grass, path edges or the polygon: off-path and leaving the polygon are rule violations that race detects with course queries, not collisions.

`env.surface()` is called once per tick at the robot position; `mu` is the tyre-ground friction for hard braking (weather already applied), `crr` the rolling resistance for e-stop coasting. Return `null` to use the panel defaults.

### 3.5 `ctx.ui`

```js
ui.addPanel({ id, title, col: 'right' | 'left', modes? }) -> body element
    // right: inside the "Otonom" pane (right column on desktop, its own tab on phones; shown on first panel)
    // left: under the parts palette
    // v1.1 modes: space-separated page modes the card shows in (tasarim sur otonom ek katalog kablolar elektrik);
    //   default from the core map: course 'sur otonom ek', race 'otonom', race-tests 'ek', autonomy 'otonom ek',
    //   harness-el 'elektrik kablolar', harness-cat 'katalog'; unknown ids show in every mode
ui.addButton(label, onClick, { id, title, cls: 'pri'|'dng'|… }) -> button   // toolbar group "Otonom test" (hidden until used)
ui.setHud(key, html | null)       // extra HUD lines, shown while driving (escape your own text with ui.esc)
ui.setWarn(key, 'bad'|'warn'|'ok', text | null)   // joins the warning list and the scene chips
ui.setAttribution(key, html | null)               // line under the viewport
ui.note(text)                     // append to the yellow note above the viewport
ui.hint(text, ms), ui.showTab('oto'), ui.refresh(), ui.esc(s), ui.fmt(v, decimals)
```

**v1.1 page modes.** A mode bar above the toolbar: Tasarım (layout, statics; leaves drive mode, stops a running race, deactivates the course), Sür (drive mode), Otonom test (course preview at the round-1 start, a large button that proxies race's `bOtonom`), Ek testler, Katalog, Kablolar (cables on), Elektrik. Shift+1…7 switch modes; `#mod=<id>` opens one after the modules load. Modes needing a module are disabled when it is missing. A `race:event` `round_start` switches to Otonom test. Event `mode` `{ mode, prev }`.

UI rules:

- Turkish text. Mark every estimate visibly ("tahmin"). Never present invented data as real.
- Inject CSS once (`<style id="sim-<id>-css">`). Prefix every class with `m-<id>-`. Reuse the page tokens (`var(--line)`, `.tb`, `.form`, `.note`, `.stat`).
- Touch targets ≥ 38 px on phones. Every control has a label or `aria-label`.
- No brand logos or trademark art in meshes, textures or icons.
- The course must call `ui.setAttribution('osm', '© OpenStreetMap contributors (ODbL)')` in `init`, because the page ships OSM-derived data.

### 3.6 `ctx.store`

`store.get(key, default)` / `store.set(key, value)`. The full key is `'robotour-sim3d-' + key`. Use `'<id>-v1'` (for example `'race-v1'` for saved "Ek testler" scenarios). `set` does nothing when `ctx.test` is true. Never touch `robotour-sim3d-v2` (the layout autosave).

### 3.7 Events (`ctx.bus`)

| Event | Payload | From |
| --- | --- | --- |
| `tick:pre`, `tick:control`, `tick:post` | `{ t, dt, n }` | core clock |
| `frame` | `{ dt, t }`: dt real seconds since the last frame (capped at 0.05), t the rAF timestamp in ms | core render loop |
| `layout` | `{ ids: Set|null, rebuilt }` (part moved or rebuilt; fires on every drag move, so debounce heavy work) | core |
| `base` | `{ params, geom }` (base dimensions changed) | core |
| `drive` | `{ on }` | core |
| `collision` | `{ name, t, x, y }`; can fire again during one contact (e.g. while the robot turns against the obstacle), so race must latch it per attempt | core physics |
| `estop` | `{ on, t }` | core (robot.setEstop) |
| `payload` | `{ on, kind, t }` | core (robot.setPayload) |
| `mode` | `{ mode, prev }` (v1.1) | core mode bar |
| `env` | `{ id }` ('test' or env id) | core |
| `ready` | `{ status }` | core |
| `report` | report object | core |
| `course:ready` | `{}` | course |
| `harness:power` | `power()` snapshot, ≤ 2 Hz | harness |
| `harness:brownout` | `{ device: 'jetson', t, v, cause: 'bms'\|'swap' }` (swap = planned pack change) | harness |
| `harness:fault` | `{ kind: 'board_off'\|'bms_trip', t, cause, v }` (v1.1, informational; race logs it on the card) | harness |
| `autonomy:status` | `status()` snapshot on change | autonomy |
| `autonomy:arrived` | `{ zone: 'L'|'U'|'S', t, est: {x, y} }`: the robot's arrival signal (lamp/siren) | autonomy |
| `autonomy:decision` | `{ repeat: bool, t }` | autonomy |
| `autonomy:stop` | `{ reason, t }` (voluntary stop with indication) | autonomy |
| `race:event` | `{ t_s, type, data }`, types as rules2026 `sim_interface`: `round_start, qr_loading_entered, enter_semi, enter_autonomous, zone_enter, arrival_signal, load_done, qr_unloading_entered, unload_done, repeat_decision, return_service, penalty, estop, voluntary_stop, attempt_end, round_end`; **v1.2** plus `team_intervention` `{ why, zone: 'S'\|'SEMI', n, carried, dist_m, hold_s, est }` (not in sim_interface: the rules allow it, the data file has no event for it) | race |

Module-to-module events carry the module id as prefix. Do not emit core events yourself.

## 4. Module APIs (cross-module signatures)

All positions are scene mm unless noted. Return `null` (not throw) when a query is outside the data.

### 4.1 course (`ctx.mods.course`)

```js
data                                  // parsed course2026.json
frame: { origin:{lat,lon}, toLatLon(xMm, yMm) -> [lat, lon], fromLatLon(lat, lon) -> [xMm, yMm] }
activate(), deactivate(), active      // world.setEnv(course env) / setEnv(null); shows/hides the course group
home: { x, y, qr }
rounds: [{ id: '0'|'1'|'2'|'3'|'4', loading: { x, y, qr, radius_mm, osm }, unloading: {…} }]   // '0' = pre-round ("preround" in the JSON)
polygon: [[x, y], …]                  // derived (±2 m), counter-clockwise
serviceArea: [[x, y], …]              // derived; label as estimate
insidePolygon(x, y) -> bool; distToPolygonEdge(x, y) -> mm
inServiceArea(x, y) -> bool
graph: { nodes: [{ id, x, y, osm }], edges: [{ id, a, b, len_mm, pts: [[x, y]…], in_area, way }], adj: Map(nodeId -> [edgeIdx…]) }
nearestNode(x, y, { inAreaOnly = true }) -> node
pathQuery(x, y) -> { onPath, dist_mm, halfWidth_mm, way: { uid, kind, surface, width_m, width_src }, tangentYaw, edgeId } | null
    // v1.1 conventions (course/geo.js): dist_mm = distance to the way centreline; onPath includes plazas; edge_mm = halfWidth − dist;
    // lat_mm signed lateral offset, + = LEFT of the way direction (first -> last OSM vertex); tangentYaw = way direction as ψ
    // (0 = north, CCW +); paths are two-way, add π for the reverse. Returns a shared object: copy what you keep.
setWeather(id)                        // v1.1 (extension): 'gunesli'|'bulutlu'|'yagmur'|'alcak_gunes' or a realism preset id; race calls it at round start
startPose(roundId) -> { x, y, yaw }   // Home, facing the first leg
camera('harita'|'takip'|'hakem'|'serbest')   // the course owns camera.near/far and fog per frame while active (no core view hook needed)
surfaceAt(x, y) -> { kind, osm_surface, mu, crr, onPath, verge }   // realism.json surfaces table + weather
canopyAt(x, y) -> 'open'|'stromovka'|'avenue'|'dense'   // realism interface_for_sim.course_link fallbacks (tree cover)
gnssClassAt(x, y) -> same classes        // v1.2: GNSS error class (stromovka inside the polygon, open on plazas)
trafficKindAt(x, y) -> 'main_avenue'|'side_path'|'near_restaurant_or_planetarium'
obstacles                             // ray.index of all static prims (also registered as source 'course')
proposePoints(rng, n) -> [{ x, y, node }]   // extra-test loading/unloading candidates, status 'proposed'
report() -> { ok, ways, prims, drawCalls, … }
```

### 4.2 harness (`ctx.mods.harness`)

```js
power() -> { soc, v_pack, v_bus, i_pack, p_w, wh_used, pack: id, vcap_mps, vcap_reason, jetson_ok, board_on, contactor, motor_power, est: true, … }
setPack(id), setSoc(soc)              // e.g. '4.4Ah' | '5.2Ah' from power.json packs; v1.2: setSoc also restarts the Wh/Ah meters
resetRun({ soc?, pack? }) -> { pack, soc }   // v1.2: full electrical reset (BMS, board latch, Jetson boot, swap, e-stop loop, counters,
                                      // Wh); soc/pack null = the user's choice (#soc/#paket flag or the Elektrik panel). Race calls it
                                      // before the first round of every run (a day run keeps the pack between rounds)
swapPack()                            // pack swap between rounds (reboots the Jetson in the model)
powerButton()                         // v1.1: EFeru board power button (latched off after an e-stop; drive-off and round_start press it)
estop: { press(), release(), pressed } // v1.1: virtual mushroom -> contactor -> robot.setEstop
cables: { visible, setVisible(on), list(), select(id), route(id), points(id), anchor(connectorId) -> { pos, dir }, rebuild() }   // tube meshes in robot.group; v1.2 points(id): built polyline (robot frame)
catalog                               // parsed catalog.json
report() -> { ok, wh_used, soc_end, min_v, brownouts, cable_count, unmatched_instances, … }
```

Harness calls `ctx.robot.setSpeedCap()` (0 while the Jetson is down: serial timeout) and **v1.1** `ctx.robot.setPowerCut()` (board off, BMS off, pack swap) in `tick:post` from the sag model, and emits `harness:brownout` when the Jetson rail would reset. When autonomy receives it, it goes to fault for the reboot time (estimate) and stops commanding.

### 4.3 autonomy (`ctx.mods.autonomy`)

```js
start(opts)                           // opts: { round, seed, headless, flags, standalone?, overrides? }; race calls it at round start
                                      // v1.1: sensor noise streams use opts.seed (ctx.rngFor), so race batch seeds change it too
setFault(dev, on)                     // v1.1: 'gnss'|'imu'|'odom'|'lidar'|'camera'|'sonar' stops publishing (race 'Ek testler' faults)
stop(reason)
resume({ qrL, qrU, loaded, delivery, t_round })   // v1.2: restart after a team intervention: keeps goals, delivery, payload and the
                                      // noise streams; estimator, heading alignment, route and give-up timers start again
enterQR(qrString, kind: 'L'|'U')      // the team (L) / organiser (U) enters a QR; parsed with rules2026 qr.parser_regex
loadDone(), unloadDone()              // referee pressed the green button / took the keg
status() -> { mode: 'idle'|'run'|'wait_load'|'wait_unload'|'returning'|'stopped'|'fault', behaviour, goal, est: { x, y, yaw, cov_xx, cov_yy }, err_m }
sensors() -> { gnss, imu, odom, lidar, camera, sonar }   // last records, shapes as realism.json "PER-TICK SENSOR RECORDS"
setParams(overrides)                  // realism.json override paths, e.g. { 'gnss.error_model.canopy_classes.avenue.sigma_m.value': 4 }
report() -> { ok, distance_m, mean_speed, max_lat_err_m, est_err_p50_m, est_err_p95_m, replans, stops, … }
```

Autonomy reads only what the real robot could know: its sensor models, the OSM graph and the QR strings. It must not read `robot.pose()` except inside sensor models (truth + noise) and in report error metrics. Lane keeping uses a synthetic camera model: lateral/heading error from `course.pathQuery` plus the realism confidence model. It never reads pixels.

### 4.4 race (`ctx.mods.race`)

```js
start(opts)                           // opts: { round: '0'..'4', scenario, seed, headless, flags }
done() -> bool                        // attempt and round finished (core headless runner stops on it)
stop(reason)
state() -> { round, phase, t_round_s, score, published_style, attempt, penalties: [] }
log() -> [{ t_s, type, data }]        // the rules2026 event log
scenarios: { presets: [], list(), save(s), load(id) }   // "Ek testler": presets + custom, ctx.store 'race-v1'
report() -> { ok, round, score, published_style, stages: [], penalties: [], end_reason, events: [], timeline: { loading_s, unloading_s, return_s }, distance_m, … }
```

**v1.2 decisions.** Team intervention (rules2026 assistance `carry_back_from_semi_autonomous`, `self_return_and_resume`, both rule/high): a stop, contact, off-path or stall in the service area or the semi-autonomous ring no longer ends the attempt; the team carries the robot to the start (1 m/s) and restarts it after `intervention_s` (estimate, default 60 s), at most `maxInterventions` (estimate, 5) times. Contact in the service area: no penalty (estimate of judge practice); contact in the semi ring: −5 and carry-back (our reading of both rules). Carrying never earns the return points; +10 needs phase `after_delivery` or `returning`. Off-path is judged outside the service area (semi ring included); polygon tolerance ≥ 2 m (polygon ±2 m); +0,5 m off-path tolerance where the width is a default estimate; borderline rulings are flagged as estimates. Our team can accuse a blocking rival (`race.accuse()`), 3rd false accusation ends our attempt. The main button always runs the standard round (`tam_tur_2026`). Leaving to Tasarım, drive off, or the test course removes `race-actors` and the zone drawings (finished runs too); autonomy hides its drawing. Reports carry `page_seed` (= `ctx.seed`, course scatter) next to the run seed. Autonomy's GNSS class comes from `course.gnssClassAt` (stromovka inside the competition polygon, open on plazas, tree-cover class outside); `course.canopyAt` stays the tree-cover raster for camera shade.

**v1.1 decisions.** The referee keeps the rules-spec service area (35 m circle around Home, semi-autonomous ring 35–50 m, both estimates); `course.serviceArea` (derived from Istrobotics standing positions) is drawn as a visual hint and used by autonomy only for its own metrics. The keg/can category passes its kind to `setPayload`. Race calls `course.setWeather` with the round weather and logs `harness:fault`. A referee stop is released at round start; harness presses the board power button on round_start and on e-stop release.

Race owns the toolbar button **"Otonom testi başlat"** (`ui.addButton(…, { id: 'bOtonom', cls: 'pri' })`). At round start it: activates the course, `robot.setPose` at the start in the service area, `robot.setPayload(false)`, `clock.reset()`, starts autonomy, and enters the loading QR. It adds actors as source `'race-actors'` (prims + footprints moved with `ray.move` in `tick:pre`). Rules come from `sim/data/rules2026.json`: read every fact as `.value`, take ambiguities from `ambiguities.value[].default`, and expose the alternatives in "Ek testler". Score = `max(0, stages + penalties)`; also report `published_style` (no deductions, as the 2026 results were published).

## 5. Data files (each builder copies its own; the sources are in the workflow scratchpad `full/`)

| File | Copied by | Note |
| --- | --- | --- |
| `sim/data/course2026.json` | course | Strip `istro_tracks.tracks[].pts` (keep the summary statistics) until the Istrobotics repo licence is checked. Keep `meta.attribution`. |
| `sim/data/rules2026.json` | race | as produced; `rules2026.md` is not needed on the site |
| `sim/data/realism.json` | autonomy | race reads `weather`, `traffic`, `event`; harness may read `drive`, `surfaces` |
| `models/wiring.json`, `models/catalog.json`, `models/power.json`, `models/parts_extra.json` | already in `models/` | harness reads them; do not move them |

Large data is fetched once with `ctx.fetchJSON`. Parse it into typed arrays where it is used per tick.

## 6. Performance budget

Measured on the core (headless Edge, SwiftShader, 1400×900, `#oztest`, real time, three runs each):

| Item | Before | After |
| --- | --- | --- |
| Core lidar (360 rays) + 3 sonars, one scan | 44.6 / 48.9 / 48.6 ms | 1.17 / 1.09 / 1.13 ms |
| `stepDrive` + `refreshSim` per step (oztest loop) | 4.09 / 4.83 / 4.13 ms | 3.48 / 3.89 / 3.84 ms |
| Physics step alone (`stepDrive`, profiled) | 0.056 ms | unchanged |
| Robot render (main view, includes PiP) | 780 draw calls, 256k triangles | unchanged |

Sensor output is unchanged at 5 test poses (lidar hits/self hits and sonar distances are identical). The 52.7 ms quoted in the task came from an earlier run and was not reproduced here; the before column is this machine and runner.

A stub run with 401 prims in a `ray.index`, a 500-ray lidar at 10 Hz and 50 Hz control took 0.13 ms per tick, about 1.2 µs per ray.

Budgets (desktop; phones get half the triangles via a lower detail level):

- **Headless speed**: the whole stack must run at least 20× real time: **≤ 1.0 ms per tick on average** with all four modules. A 60 min round is 180 000 ticks, which must finish in ≤ 3 min.
- Per tick, roughly: autonomy ≤ 0.5 ms (lidar 500 rays at 10 Hz ≤ 2 ms per scan; camera model 20 Hz; GNSS 1–10 Hz; sonar 3 × ~15 Hz; EKF and controller), race ≤ 0.2 ms (actors ≤ 60), harness ≤ 0.05 ms, course queries ≤ 20 µs each (grid-indexed, no linear scans over all ways).
- No per-tick allocation of arrays over ~100 elements; reuse buffers.
- **Rendering** (on top of the robot): course ≤ 120 draw calls and ≤ 400k triangles (merge paths per surface kind; `InstancedMesh` for trees, benches, lamps, bins, bollards; ground as a few large meshes with tiled canvas textures; no GLB per tree). Harness cables ≤ 40 calls and ≤ 60k triangles (merge tubes per colour). Race actors ≤ 30 calls and ≤ 50k triangles (instanced). Only objects within ~10 m of the robot cast shadows (the shadow box is ±2.2 m around the robot anyway).
- Textures are procedural canvases (no downloaded images), ≤ 1024² each, ≤ 12 new textures in total.
- `frame` handlers ≤ 1 ms. DOM updates ≤ 10 Hz.
- Proxies: trunk = `cyl`; benches, bins, walls = `box`; buildings = `convex` prisms or boxes; the canopy needs no proxy (the lidar plane is about 0.4 m high) unless it is below 2.5 m.

## 7. URL flags (all in `location.hash`, `&`-separated)

Core (existing, unchanged): `temiz`, `oztest`, `teker=`, `sec=`, `gorunum=ust|yan|on|persp`, `sur`, `poz=x,y,deg`, `oto=gaz,dönüş`, `adim=N` (with `sur`: N steps of 1/60 s), `fren`.

Core (new):

| Flag | Meaning |
| --- | --- |
| `otonom` | after modules load, call `race.start(opts)`, else `autonomy.start(opts)`, else just drive mode |
| `tur=0..4` | round (0 = unscored pre-round), default 1; passed as `opts.round` |
| `senaryo=<id>` | Ek testler scenario id; passed as `opts.scenario` |
| `seed=<uint>` | RNG seed, default 20260919 |
| `adim=N` | with `otonom`: run N ticks of 50 Hz synchronously, then report |
| `sure=S` | with `otonom`: run S simulated seconds synchronously, then report |
| `rapor=1` | with `otonom` and no `adim`/`sure`: run until `race.done()` (cap `azami=S`, default 4200 s), then report |
| `modtest` | run every loaded module's `selfTest(ctx)`, then report |
| `modul=a,b` | load only these modules (others `status: 'off'`) |

All of these mark the page as a test page, so the layout autosave is never written.

Module flags (implement, document them in the file header, and pass them through `opts.flags`): race `kat=fici|teneke`, `hava=gunesli|bulutlu|yagmur|alcak_gunes`, `saat=HH:MM`, `yaya=<factor>`, `cezasiz=1`; autonomy `gnss=open|stromovka|avenue|dense`, `iz=1` (keep a trace for replay); harness `paket=4.4|5.2`, `soc=0..1`, `kablo=0|1`, `direnc=yeni|yasli` (v1.1, pack internal resistance); course `parkur` (activate the course without a run).

Core page flag `mod=tasarim|sur|otonom|ek|katalog|kablolar|elektrik` (v1.1): open that mode after the modules load (not a test flag).

### 7.1 Headless report

After a headless run the core writes the report to `window.__simReport`, to `document.body.dataset.report` (JSON, readable with `--dump-dom`), and posts `{ simReport }` to `window.parent` (for iframe phone wrappers):

```js
{ schema: 'robotour-sim3d-report/1', seed, flags, modules: { <id>: { status, err?, ms? } }, ok,
  modtest?: { <id>: selfTest result }, started: 'race'|'autonomy'|null,
  core: { ticks, simTime_s, wall_ms, ms_per_tick, pose: { x, y, yaw }, v, hit, blocked },
  course?, harness?, autonomy?, race?,     // api.report()
  busErrors: { <event>: count }, wall_ms, error? }
```

`ok` is false when any module status is `error`, any report or selfTest has `ok: false`, or the run threw an exception.

Examples (static server on 127.0.0.1 only; modules need http):

```
sim3d.html#otonom&tur=1&rapor=1&seed=1           full round 1, until the referee ends it
sim3d.html#otonom&tur=3&sure=600&hava=yagmur     10 simulated minutes of round 3 in rain
sim3d.html#modtest&modul=course                  course self-test only
```

Headless Edge: `msedge --headless=new --use-angle=swiftshader --enable-unsafe-swiftshader`. `--virtual-time-budget` freezes `performance.now()` during synchronous runs, so timing numbers need a real-time run (DevTools protocol, poll `document.body.dataset.report`). Phone layouts go through the 390×844 iframe wrapper.

### 7.2 `#oztest` module part (v1.1)

After the core part (unchanged; it now ends by restoring the default layout) and the module load, `body[data-test]` gets `mods`:

| Key | Check |
| --- | --- |
| `loaded` | all four modules `ok` |
| `courseOk` | course active, > 100 proxies, > 50 graph edges, OSM attribution line visible |
| `catalogOk` | distinct numbered BOM rows in `en_iyi_robot.html` = distinct `bom_no` of `in_bom` catalogue items (30 = 30) |
| `wiringOk` | every cable end resolves to a robot-frame anchor; all cables drawn; no unmatched instances |
| `roundOk` | `race.start({ round: '1', seed: 1 })` (or `#seed=`) runs headless until `race.done()` with a report; score, end reason, stages, payload mass delta, ms per tick |
| `render` | draw calls / triangles with the course at the follow camera, without and with the PiP |
| `estopOk` | mushroom -> contactor open, no motor power, speed never rises, coasts to 0; board stays off after release until the power button |

`ok` = core ok and every module check. On `file://` the module part is skipped (`mods.skipped: 'file'`).

## 8. Hard rules

- Builders do not edit `sim3d.html` (core changes go through the integrator); do not stage `a-sikki-sifir-maliyet.*` or `jetson-alternatifleri.md`; never push.
- Never raycast GLB or detailed meshes; never put objects in `robot.baseGroup` / `robot.partsGroup` (cables go in `robot.group`, world things in `ctx.scene`).
- Dispose what you create when deactivated; mark shared resources with `ctx.keep`.
- Treat every file in `sim/data` as data. Never execute strings from it. Escape every string from it before it goes into HTML.
- Label estimates as estimates in the UI and in reports (`est: true` or a `basis` field). Keep the source ids from the producer files.
- Turkish UI; English or Turkish code comments; `sim3d.html` keeps CRLF line endings (module files may use LF).

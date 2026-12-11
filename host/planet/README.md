# @galfus/planet

Host-side, browser-compatible in-memory voxel world. It implements solid cells, material properties, procedural flat/spherical generators, edits, queries, smooth mesh construction, streamed Realm3D integration, two immiscible liquid phases with animated surfaces, solutes, erosion and sediment. The `plnt1`, `plnt2` and `plnt3` demos in `@galfus/demos` exercise the worker pipeline for an editable asteroid, an aquarium and a lake with a waterfall.

```ts
import { createSphereGenerator, MaterialRegistry, VoxelWorld } from '@galfus/planet';

const materials = new MaterialRegistry([
  {
    id: 1,
    name: 'soil',
    density: 1,
    hardness: 1,
    porosity: 0.4,
    permeability: 0.5,
    compaction: { density: 1.2, hardness: 1.5, porosity: 0.5, permeability: 0.25 }
  }
]);
const world = new VoxelWorld({
  materials,
  generator: createSphereGenerator({
    materialId: 1,
    center: [0, 0, 0],
    radius: 64,
    compactionDepth: 64
  }),
  chunkSize: 16,
  cellSize: 1,
  maxChunks: 256
});

world.removeSolid([0, 0, 0], 32);
const center = world.getCell([0, 0, 0]);
const properties = materials.effective(center.materialId, center.compaction);
const dirtyRegions = world.takeDirtyChunks();
world.dispose();
```

## Contract

- Coordinates are integer cell coordinates; chunk coordinates use floor division, including negative values. A chunk snapshot is indexed `x + size * (y + size * z)`. Cell centers in world coordinates are `(coordinate + 0.5) * cellSize`.
- IDs 1–65535 identify registered solid materials; 0 is empty. Occupancy and compaction are integer values from 0 to 255. Empty cells have zero material and compaction. One occupancy unit is 1/255 of a cell; there is no implicit rounding of edit values.
- `setCell` changes occupancy explicitly, and `addSolid`/`removeSolid` add or remove exact occupancy units. A different solid cannot replace a nonempty cell; remove it explicitly first. Additions that overflow or removals that exceed the current quantity throw without changing it. Editing occupancy is an intentional host source or sink, not a simulation of material movement.
- A material defines base apparent density, hardness, porosity and permeability; compaction multipliers interpolate linearly from 1 to their full-compaction value. Porosity and its multiplier are bounded by 1. Coefficients are game units. Material definitions are copied and immutable.
- Built-in generators are deterministic, seed-independent `flat-v1` and `sphere-v1` shapes. They use cell centers and fully occupied/empty cells; depth changes initial compaction and excavation does not recalculate it. Custom generators must be deterministic and side-effect-free and return valid cells. Invalid generation does not publish a partial chunk.
- Reading a cell or snapshot generates its entire chunk if absent. Once `maxChunks` is reached, generating another chunk throws; chunks are never automatically evicted. `releaseChunk` releases only an unedited, unpinned chunk, which can later be regenerated; it returns `false` for absent, edited, or pinned chunks. `retainChunk` pins a chunk and returns an idempotent release function. Edited state is lost when the world is disposed or the process ends. `residentBytes` counts the four bytes per cell in resident typed arrays, not snapshots, temporary buffers, JS overhead or render resources.
- Chunk snapshots are copies and cannot mutate world state. New chunks and edits invalidate the chunk and resident neighbors whose two-cell meshing/normal halo overlaps, including diagonal neighbors. `takeDirtyChunks` consumes this queue; chunk revisions change on actual edits, whereas neighbor invalidations do not change their content revisions.
- `dispose` is idempotent; other world operations after disposal throw. No world operations provide persistence or background execution.

## Validation and benchmark

The historical mesh and rendering timings below were collected before refined reconstruction became the default; rerun them before using them to assess current performance.

Run `bun test host/planet/test` and `bun scripts/benchmarks/voxel-phase1-browser.ts`. The browser workload generates 256 chunks of 16³ cells via `getChunk`, including snapshot copies, then performs 1,000 single-cell removals. One headless Chromium run on the phase 0 reference machine reported 4 MiB resident typed-array buffers, 24.7 ms generation/snapshot time and 2.5 ms editing time. This is a single indicative CPU run, not a frame-time, GPU, collision, liquid or low-end device measurement. See `docs/voxel-world-phase-0.md` for the target and caveats.

## Surface and Realm3D integration

`buildPlanetMesh(world, chunkCoord, color?, options?)` reconstructs an isosurface from cell-center occupancy using a consistent tetrahedral subdivision. Terrain and liquid surfaces sample the scalar field twice per cell axis using trilinear interpolation. A limit of 4,194,304 scalar grid samples per mesh is enforced before allocation; reduce the chunk size if exceeded (the largest supported chunk is 79³ cells). The mesh samples generated but nonresident neighbors without allocating chunks. A material color callback supplies linear RGBA values for the solid side of each edge. Geometry is local to the chunk, and all materials share the caller's Realm3D material. This changes only reconstructed geometry, not authoritative cells: in one radius-3 sphere test, 136 occupied cell volumes produced a refined mesh volume of 130.31 (4.18% lower). This result does not establish a general bound. No LOD or UV generation is implemented.

The shared terrain and liquid mesher uses `connectivity` (0–1, default 0.85) to reinforce one-cell axial gaps bounded by occupied samples. Set it to 0 to disable this filter. It is a local approximation, not a guarantee that every hole or diagonal gap is closed. It may close narrow passages or conceal a one-cell excavation; choose a lower value when those details matter. Fully solid cells block liquid bridging. The filter does not change stored cells, but `PlanetRealmAdapter` uses the resulting terrain mesh for both rendering and collision, so the collider can differ from the cell simulation. Material assignment stays discrete and deterministic.

An optional fourth argument `{ smoothing: 0..1 }` also filters the sampled density using adjacent cells before extracting the surface. Smoothing and connectivity increase the meshing halo. `PlanetRealmAdapter` tracks solid revisions across that expanded halo. The streamed meshing worker tracks the chunks it reads for each surface. A host calling `buildPlanetMesh` directly must invalidate all affected regions itself.

Create `PlanetRealmAdapter(world, boundRealm, materialId, color?, origin?, transformMesh?, meshOptions?)`, call `addRegion` for desired chunk coordinates and `sync` after edits. `meshOptions` accepts `smoothing` and `connectivity`. The optional mesh transformer receives each generated mesh before publication; geometry changes also affect the collider and the world revision must be retained. The adapter creates and owns one model, geometry and fixed TriMesh collider per region; the caller owns the world, realm and material. `setOrigin` sets a host-selected global offset, and `sync` republishes transforms. `removeRegion` or `dispose` releases adapter resources. Call `sync` before collision queries or physics steps requiring updated results. The adapter owns the world's dirty queue: another consumer or adapter must not consume it concurrently.

Publication is synchronous and each geometry is flushed separately. `sync(maxRegions)` processes at most that many regions and returns the number processed; the default processes all. `sync(0)` collects dirty regions without publishing. `pendingCount` counts collected outstanding updates, and `getRegion` reports the last published world revision. Changes still in the world's dirty queue are collected at the next `sync`. An exception marks every managed region pending with unknown published revision, since a flush can partially commit; retry `sync` to rebuild and republish them. The adapter pins registered chunks until their region is successfully removed. This is eventual recovery, not atomic visibility across chunks; a chunk count budget does not guarantee a wall-clock deadline. Vertex/collision rebuild costs are significant; batching and background meshing remain future work.

## Residency and scheduling

`PlanetScheduler` tracks registered chunks with `active`, `reduced` or `paused` modes. Registration pins the chunk; `unregister` releases the pin only when no queued or in-flight work refers to it. The scheduler enforces configured `maxRegions` and `maxPending` limits and rejects new work explicitly at capacity. The world independently enforces `maxChunks`.

The host explicitly queues each job with `enqueue([coord, ...])`, advances the scheduler's integer clock with `advanceTick()`, and calls `claim()`. A job is one indivisible group: it is claimable only when **every** member is eligible. A paused member blocks the whole group; reduced members are eligible every `reducedInterval` ticks, including tick 0. A region can complete at most one job per tick. Paused time does not silently enqueue work or accumulate catch-up steps. Independent jobs can pass blocked jobs, but jobs sharing a blocked region keep their order. The host controls how many jobs it processes and can inspect `pendingCount`.

A claim returns an immutable lease with the world revision. Only one job may be in flight; modes and the clock cannot change for an in-flight group. Check `isCurrent(lease)` before using a result. `complete(lease)` acknowledges scheduling only: it requeues a stale lease and returns `false` if the world revision changed. `retry(lease)` explicitly requeues failed work, and `cancel(jobId)` explicitly discards queued work. Queue and lease metadata stay in memory until acknowledged, canceled or the scheduler is disposed. Dispose the scheduler and rendering adapter before disposing the world.

The scheduler itself does **not** execute a solver, apply changes, roll back arbitrary host writes, or perform a cross-region transaction. Group eligibility prevents scheduling part of a requested group; a solver must stage and atomically commit its own transfers and check revision freshness. Do not treat a lease as a guarantee that arbitrary external changes are transactional.

## Single-phase liquid

`LiquidSimulation` owns one liquid phase attached to a world. Each cell's free amount is a fraction of cell volume from `0` to `1 - solidOccupancy / 255`. Liquid buffers are allocated by chunk as needed: a Float64 free amount and three Float32 flow components per cell, plus an optional Float64 pore amount array. A chunk with a liquid buffer is pinned until `releaseEmptyChunk` succeeds or the simulation is disposed. Only one liquid simulation can be attached to a world. Solid edits that would overlap its liquid or reduce pore capacity below the held liquid are rejected. `addLiquid` and `removeLiquid` are explicit source/sink operations, reject overflow or underflow rather than clipping, and are tracked by `stats`. `dispose()` requires both free and pore liquid to be drained; `dispose({ discard: true })` explicitly discards them.

```ts
const scheduler = new PlanetScheduler(world, { maxPending: 8 });
const liquid = new LiquidSimulation(world, {
  stepSeconds: 0.05,
  gravity: { type: 'constant', vector: [0, -1, 0] }
});
const upper = [0, 1, 0] as const;
const lower = [0, 0, 0] as const;
scheduler.setMode(upper, 'active');
scheduler.setMode(lower, 'active');
liquid.addLiquid([0, world.chunkSize, 0], 1);
scheduler.advanceTick();
scheduler.enqueue([upper, lower]);
const lease = scheduler.claim();
if (lease) liquid.step(scheduler, lease);
// Inspect an individual cell using liquid.getCell(position).
```

A step processes exactly the chunks in the lease. Faces bordering other, paused, or unregistered chunks are **closed for that step**; to exchange across a chunk boundary, the caller must schedule both chunks in the same eligible group. No liquid is removed or silently queued at a closed boundary. A stale lease is requeued. The solver computes transfers against one solid/liquid snapshot, enforces donor and receiver limits, allocates required destination buffers, then acknowledges the lease and applies the whole group synchronously. Errors before commit leave inventories unchanged and requeue the job. `maxCellsPerStep` bounds the group size; split work or adjust the bound deliberately, understanding that separate groups have closed boundaries.

Gravity is either a constant world-space vector or a radial direction towards a host-provided center, with zero gravity exactly at the center. Free transfers combine fill difference, gravity and a bounded lateral pressure contribution from the connected liquid above each cell. The column follows the axis most aligned with local gravity and ends at dry cells, solids or unleased chunks. Partial fills attenuate the pressure they transmit. `viscosity` defaults to `1` and reduces the free transfer rate in all directions. When two phases share a donor cell, the rate uses their volume-weighted viscosity. The mobility limit keeps low-viscosity transfers bounded. `getCell(position).flow` is a clamped world-axis vector derived from the committed free-liquid transfers, in gameplay units per second, with configurable `maxFlow` and `flowEpsilon`. It becomes zero when the local flow falls below that threshold; pore-only flow is not represented in this vector.

### Porosity and infiltration

Pore capacity is `solidOccupancy / 255 * effectivePorosity`; it is inside the solid bulk and separate from free capacity. `getPoreCell(position)` returns the current pore amount, capacity, saturation and effective permeability. Material compaction modifies porosity and permeability according to the registered multipliers. `addPoreLiquid` and `removePoreLiquid` are explicit sources/sinks, subject to capacity and included in the same source/sink totals as free liquid. Direct injection can deliberately put water into an impermeable material; permeability controls subsequent movement, not whether a host may inject it.

Each atomic leased step first computes free-liquid transfers, then stages exchange between free space and pores in the same or adjacent cells, and between neighboring pores. Permeability zero blocks those porous exchanges. Viscosity also slows the approximate pore transfer rate. Exchange uses only the leased chunks and preserves closed boundaries. A failed calculation or allocation requeues the entire step without committing either compartment. The scheduler's queued group is the pending work; there is no separate pending-liquid reservoir or implicit transfer into an omitted chunk.

Solid removal, deposition and compaction changes are rejected when the new free or pore capacity would be lower than the liquid already stored. The host can remove liquid explicitly before retrying; automatic expulsion is future work. `stats` includes `freeLiquid`, `poreLiquid` and their `totalLiquid`, plus the optional pore-array memory. Suspended solids do not enter pores: they remain in the free cell as retained residue if infiltration or draining removes its free liquid. This simplified filtering does not model particle size or clog pores. Viscosity does not automatically determine the optional secondary-phase permeability cutoff. There is no on-disk save/reload in the current in-memory foundation.

### Erosion, sediment and granular solids

Material definitions may provide `erosion: { threshold, rate, settlingRate }` and/or `granular: { rate }`; materials without those properties do not erode, settle, or relax automatically. Configured materials require positive density. The threshold is compared to the magnitude of the liquid's last committed, clamped free-flow vector. Erosion accrues occupancy units at `rate * min(1, flow - threshold)` per second when adjacent free liquid exceeds the threshold; settling accrues occupancy units at `settlingRate` per second when local flow is at or below it. Granular relaxation accrues units at its `rate` per second. Unused fractional units are retained as bounded rate debt; debt is not material mass.

Create one `SedimentSimulation(liquid, options?)` per liquid simulation. `add(position, materialId, mass)` is an explicit source requiring free liquid; `remove` is an explicit sink and can remove dry residue. `getMass`, `totals` and `stats` expose per-material inventory and source/sink accounting. The units are gameplay mass: each removed solid occupancy unit becomes `effectiveDensity / 255` sediment mass; deposition uses the density of the target solid. Suspended mass is treated as not displacing water volume. Multiple materials retain separate sparse Float64 arrays per chunk. `maxMaterialsPerChunk`, `maxMassPerCell` (per material), `maxCellsPerStep` and `maxDebtEntries` provide explicit limits. A limit failure rejects and requeues the whole step instead of dropping material. `stats().residentBytes` covers sediment arrays, not transient copies, transfer records, debt maps or object overhead; `debtEntries` reports their count.

When a `SedimentSimulation` is attached, `liquid.step` transports each material in proportion to the actual accepted free-liquid transfers, in the same atomic group. Pore transfers do not carry sediment. If the liquid step cannot store a transported material, neither the liquid nor sediment update commits. An explicitly drained or infiltrated cell can therefore retain dry sediment; it can settle or be removed later. Dispose the sediment simulation before the liquid; disposal requires removing all sediment unless `{ discard: true }` is explicitly supplied.

Erosion, settling and granular movement are run separately with `sediment.step(scheduler, lease)` after the liquid step. Enqueue the same region group for each operation and advance the scheduler between them; scheduler ticks are scheduling epochs, while both solvers use `liquid.stepSeconds` as their simulated duration. A group boundary not included in the lease is closed. Erosion converts solid units to sediment in an adjacent free-liquid cell. Settling deposits in the neighboring cell along the dominant local gravity axis only if the material is compatible and solid/liquid capacities permit it. Granular relaxation moves solid along that axis; differing materials or compaction values do not merge. Saturated pore liquid and free water are never displaced automatically: operations that would exceed their capacities are deferred. This is a simple gameplay model, without angle-of-repose avalanches, detailed shear or particle-size-dependent filtration.

For a reproducible headless browser workload run `bun scripts/benchmarks/planet-sediment-browser.ts`. One reference-machine run with two 16³ chunks, 8,192 processed cells, two warmups and ten measured steps reported liquid p95 5.5 ms and sediment/solid-step p95 31.9 ms, 64 KiB of persistent sediment arrays, 2,184 debt entries, no queued jobs and solid-plus-sediment mass drift 5.8e-11. Timings exclude rendering and GPU completion and are not low-end measurements; current costs remain above the provisional target and need optimization.

### Dissolved solids and immiscible liquids

`SoluteSimulation` attaches to one configured liquid phase and may coexist with `SedimentSimulation`. Configure each eligible solid with a `SoluteRule`: `materialId`, `solubility` (mass per free-liquid volume), `dissolveRate` and `precipitateRate` (solid occupancy units per simulated second). Rates are quantized; fractional units are retained as bounded rate debt. Unregistered solids do not dissolve. Run `solute.step(scheduler, lease)` in its own scheduling epoch, alongside the liquid and sediment steps, using the same region group and `liquid.stepSeconds` as its simulated duration.

Dissolution transfers exact solid mass into an adjacent free-liquid cell up to its configured solubility. Precipitation deposits supersaturated solute into compatible available solid space in the dominant gravity direction. Pore capacity, material identity and free-liquid capacity are respected; blocked transformations remain pending as retained material/rate debt. The host can explicitly `add` solute to wet free liquid, `remove` it from free or pore storage, inspect it with `getMass` and `totals`, and inspect bounded memory and explicit source/sink counters with `stats`. Dissolution and precipitation are internal transfers; their mass is accounted for by comparing dissolved inventory with solid mass, not by the external source/sink counters.

Dissolved material follows accepted free-liquid transfers and free/pore exchange; the sediment and solute transports are prepared together, so a capacity failure rolls back the liquid step and both inventories. Direct removal of liquid leaves its solute in the cell as concentrated or dry residue; a host modeling removal of a solution must explicitly remove its solute too. Pore solute remains accounted for even if pore water is drained, and a solid edit that would shrink its pore capacity is refused. Reactions currently operate against free liquid; pore solute is transported and retained but does not directly dissolve or precipitate there. Dispose the solute and sediment simulations before the liquid; nonempty solute disposal requires explicit `{ discard: true }`.

`ImmiscibleSimulation` adds a second, independently accounted liquid phase to the existing `LiquidSimulation`. Configure `primaryDensity`, `secondaryDensity`, `secondaryViscosity`, `separationRate` and an optional `minPorePermeability`; the primary phase uses the existing liquid viscosity. Inject and remove the secondary with `phases.add(position, amount, compartment?)` and `phases.remove(...)`; `liquid.addLiquid` and `liquid.removeLiquid` operate on the primary phase. `compartment` is `free` or `pore`. Sources must fit the available capacity and sinks must have enough of their own phase. Remove all secondary liquid and dispose its solute simulation before disposing the phase simulation. Dry solute or sediment remains explicitly accounted for when its carrier is removed.

Bulk liquid transport and density separation are separate scheduler jobs. Schedule `liquid.step(...)` and `phases.step(...)` on their own leases, advancing the scheduler tick between jobs. Include both neighboring regions in the same job to allow cross-region transfers; excluded and paused regions are closed boundaries. Density separation swaps equal volumes, allowing lighter liquid to rise even when both cells are full. Both phases and their solutes follow committed free and pore transfers; suspended sediment belongs to the primary phase. Viscosity influences the phase split and porous mobility. The porous mobility uses an approximate volume-weighted viscosity sampled before the bulk step, rather than resolving a sub-cell interface.

Create a `SoluteSimulation` with `phase: 'primary'` (the default) or `phase: 'secondary'` and solvent-specific rules. Each phase may have one such simulation. Solutes move with their carrier, and dissolution and precipitation use that carrier's free volume. `phases.agitate(position, intensity, compartment?)` marks a fraction of the secondary as dispersed, without adding mass; dispersion settles at `separationRate` during phase steps. `phases.getCell` reports primary, secondary, dispersed volume and separate free-phase flow vectors. For rendering, pass `phases.primarySurface` and `phases.secondarySurface` separately to `buildLiquidMesh` or `LiquidRealmAdapter`, with different materials. Flows describe the most recent bulk or phase step; they are not a continuously integrated velocity field.

This is a bounded two-phase gameplay model, not a detailed fluid or chemical solver. Cells can contain both phases; their internal interface and reconstructed surfaces are approximate, and overlapping transparent surfaces have no guaranteed ordering or refraction. Emulsion settling does not model chemical surfactants. A solute rule can set `minPorePermeability`: movement into less permeable pores leaves that solute at the source, conserving it even if the carrier moves away. This is a gameplay threshold, not a particle-size simulation. Pore flow slows with viscosity. The optional secondary-phase `minPorePermeability` prevents that liquid from entering less permeable pores, while allowing primary liquid and its carried components to pass. Choose the threshold alongside viscosity as a gameplay rule; it is not derived automatically from physical units. The cutoff conservatively reserves primary liquid across competing pore transfers and can underuse available throughput in a mixed cell. Solutes have no pore-space dissolution reaction, chemical reaction, or phase partitioning. Per-phase pore flow is not exposed for rendering. A phase step allocates work proportional to all leased cells. The phase 8 acceptance scenarios are implemented; representative low-end performance remains a phase 9 concern. Bulk and pore transfers of at most eight machine epsilons of cell volume are deferred when the phase simulation is attached, avoiding unrepresentable phase changes.

`bun scripts/benchmarks/planet-solute-browser.ts` runs a headless browser workload with 8,192 cells and coexisting sediment/solute; one reference run measured p95 43.5 ms for a liquid plus solute-reaction cycle, excluding rendering and GPU completion. This remains above the provisional performance target and does not measure the new two-phase simulation.

## Liquid surface and flow effect

`buildLiquidMesh(liquid, coord, options?)` extracts one boundary from cell-centered liquid amounts on the same subcell grid as solid terrain. This is the default in the liquid realm adapter and worker mesh requests for both liquid phases. `surfaceThreshold` is a visibility cutoff between zero and one, with a default of 0.05. The mesh is a visual estimate of the stored volume. It reads neighboring chunks without allocating them.

Under constant or radial gravity, local terrain contacts shape shallow layers along floors, slopes and walls. The wet edge tapers to the solid, while bulk liquid thickens connected layers as a channel fills. Falling liquid can join a pool along a continuous wet path. An air gap preserves a separate droplet. The mesher combines these contributions before triangulating and clips the resulting faces against the terrain. Sources without gravity use the free-liquid field. Set `surfaceSupport: false` to reconstruct from this field without terrain contact shaping.

Use the same `smoothing` and `connectivity` values for terrain meshing and the liquid's `solidMeshOptions` to align their contact. These options default to the terrain mesher's defaults. The shared `connectivity` option on liquid itself reinforces small gaps in the liquid samples. Liquid `smoothing` ranges from 0 to 1, defaults to 0 and blends neighboring amounts to round transitions. The filters can change apparent thickness and join nearby wet patches. The adapter tracks changes in the sampling halo when the source provides regional revisions. Hosts calling the builder directly must invalidate regions affected by liquid or terrain changes.

`simplifyTolerance` defaults to 0.065 cells. Edge collapse and a local Taubin pass reduce short edges and smooth the geometry while preserving chunk seams and terrain contact contours. Set the tolerance to zero to use the triangulated surface directly. `flatShading` defaults to true and assigns face normals after simplification. Set it to false for interpolated normals. The asteroid sets the shader's animation contrast to zero to make the geometry easier to inspect.

Each vertex's normalized world-space flow is interpolated from nearby wet cells and projected onto the surface tangent plane. The signed X and Y components occupy `uv1.xy`, and Z occupies `uv0.x`; `uv0.y` is reserved. `LIQUID_FLOW_EFFECT` reprojects the interpolated vector against the fragment normal and animates procedural bands using the engine's `SurfaceInput.time` and world position. Zero flow has no time-varying bands. `flowMode: 'chunk'` uses one amount-weighted chunk average as a cheaper fallback; it can show a flow discontinuity across chunk borders. World-space projection avoids a fixed up axis, but changing the render origin may shift the procedural phase.

Both UV channels are reserved for flow: ordinary UV-mapped material textures, normal maps and parallax effects are **not compatible** with this effect. A future generic geometry/material capability is needed to support them simultaneously. Vertex colors remain white and are not used to encode flow; the engine multiplies them into the material albedo. The adapter creates an owned material, using transparency when its configured alpha is below one; transparent ordering and refraction are not guaranteed.

Create `LiquidRealmAdapter(liquid, boundRealm, options?)`, register visible chunks with `addRegion`, and call `sync(nowSeconds, maxRegions?)` with monotonic caller-provided time. It owns and releases its material, models, geometries and chunk pins, but not the world, liquid simulation or realm. It does not create colliders. For `LiquidSimulation`, revisions track liquid amounts and flow and solid edits in the sampling halo, and already-empty regions are skipped when no visible liquid can reach their mesh. Custom surface sources without the optional revision and dry-region hooks fall back to conservative world-wide invalidation. The host must continue calling `sync`, including while simulation is paused if player edits must become visible. Dispose the adapter before disposing its liquid or world.

`maxRegions` limits chunk uploads per call, `minIntervalSeconds` limits update frequency, and `maxLagSeconds` makes overdue work eligible despite the minimum interval. Call `stats(nowSeconds?)` to inspect pending regions, oldest detected pending age, overdue status, last mesh/build time, CPU upload/flush time and canonical vertex/index bytes. The age begins when `sync` detects the revision, not when the simulation changed. These are **observable limits**, not a hard deadline: a small work budget, slow processing or infrequent calls can exceed the lag threshold. Each geometry is published separately; failed syncs mark all registered regions pending for recovery and do not make a multi-chunk update atomic. Scanning registered regions for changed dependencies still has a cost, and a limited budget can leave visible updates pending.

The Chromium/WASM fixture `bun scripts/benchmarks/liquid-flow-render-browser.ts` exercises the adapter and actual liquid mesh, then tests still water and opposite signed flow vectors on identical quad topology. In one headless SwiftShader run, the still image was unchanged, the two patterns shifted by +14 and -14 pixels, and the actual liquid surface affected 5,840 pixels. It also renders both phase surfaces through independent SDK adapters and checks their pixels separately: a reference run measured 7,574 primary and 3,112 secondary pixels with no engine errors. This verifies the channels and shader for this backend, not every GPU or transparency ordering case.

The separate `bun scripts/benchmarks/liquid-mesh-native.ts` CPU workload measured one 16³ liquid chunk on the phase 0 machine using the debug native library. In one run, cell-flow meshing had p95 31.0 ms and SDK packing/flush p95 2.4 ms; chunk-average flow had p95 15.4 ms and 2.2 ms respectively. Each replacement sent approximately 859 KiB of canonical vertex/index data. These runs exclude simulation and GPU completion, do not establish low-end performance, and show that further optimization and/or conservative budgets are needed.

`stats(scheduler?)` reports total liquid, source/sink totals, resident liquid-array bytes, the leased cell count (`activeCells`), the number prepared for liquid flow (`candidateCells`), step time, pending jobs and an estimate of temporary typed-array bytes. It excludes active-index sets, JS objects, garbage awaiting collection, render resources and GPU allocations. Dispose the liquid simulation and scheduler before the world. The tests cover 10,000 closed steps, sources/sinks, multi-chunk capacity, paused boundaries, radial gravity, stale work and failed calculations.

The liquid solver maintains per-chunk indices for free and pore liquid, expands a face-neighbor frontier for free flow and another for subsequent porous exchange, and reads solid properties from the current world snapshot. Thus terrain edits near wet cells affect the next step, and cross-chunk exchanges remain within the lease. Phase separation, erosion, suspended sediment, dissolved components and granular material use occupied or adjacent indices; granular solids remain eligible even without liquid. Player edits update the granular index. If at least one sixteenth of a liquid lease is occupied, liquid and phase processing use a dense fallback to avoid excessive set construction. Candidate indices are visited in the original region/local order and transactions retain their existing commit and rollback behavior. The work is not fully sparse: dense typed-array staging, some snapshot copies, phase buffers, aggregate statistics, and rendering updates still scale with leased or resident cells. Active sets consume additional JS memory.

Run `bun scripts/benchmarks/planet-demo-update-native.ts` to measure the asteroid's liquid simulation and incremental publication with a 10 Hz simulation and a one-region-per-frame budget. A headless Bun run with connectivity and terrain support enabled measured simulation p95 6.5 ms and publication p95 39.4 ms, with 15 regions still pending after six simulated seconds. This CPU-only workload excludes GPU rendering and does not establish browser or low-end performance; it shows that publication can still lag or cause frame spikes under load.

Run `bun scripts/benchmarks/planet-active-cells.ts` for a sparse porous fixture with 131,072 leased cells. One Bun 1.4.5 run after three warmups measured 12 steps: the sparse path inspected 1,611 candidates in the last step (p50 7.53 ms, p95 13.72 ms), while a test-only forced dense fallback inspected 131,072 (p50 35.79 ms, p95 64.10 ms); final free and pore buffers were identical. The dense fallback is forced by marking dry indices active, so it is a controlled comparison of current execution paths, not a benchmark of the former solver. This short CPU-only fixture excludes rendering, active reactions, mixed liquids and peak memory; it is not a low-end-device or frame-time measurement.

Run `bun scripts/benchmarks/planet-liquid-browser.ts` for the browser CPU workload: 32 chunks of 16³ cells, 131,072 processed cells, 1,024 initially wet cells, two warmups and ten measured steps. A single headless Chromium run on the phase 0 reference machine measured p50 47.7 ms and p95 60.6 ms, with 1.25 MiB liquid arrays, 0.5 MiB solid arrays, about 11.5 MiB of estimated temporary typed arrays and absolute mass drift of 9.1e-11 from an initial 512 units. It excludes rendering, physics, object/GC overhead and GPU work. This exceeds the provisional 4 ms target; it is not a low-end measurement. Optimization, smaller work groups and scheduling must be evaluated before asserting real-time performance at this workload.

`bun scripts/benchmarks/planet-liquid-browser.ts --porous` uses the same 32-chunk size with solid porous cells and both free and pore liquid. One reference-machine Chromium run measured p50 80.9 ms and p95 108.4 ms, 3 MiB liquid arrays, 0.5 MiB solid arrays, about 30.5 MiB of estimated work arrays, no pending jobs and absolute mass drift 2.46e-11 from approximately 614.4 units. It likewise excludes object/GC, rendering, physics and GPU costs. These are early CPU measurements, not performance guarantees; the provisional 4 ms target remains unmet.

The native integration test exercises edited and empty geometry, raycast/spherecast, a failure after partial publication, retry, cleanup and rebasing near 10,000,000 units: `GALFUS_TEST_NATIVE_PHYSICS=1 bun test host/planet/test/realm-adapter-native.test.ts`. To verify GPU pixels using the host-generated geometry, run `bun scripts/benchmarks/planet-render-fixture.ts`, then `GALFUS_HOST_GEOMETRY_FIXTURE="$PWD/.tmp/planet-render-geometry.json" cargo test -p galfus-realm-3d host_geometry_fixture_renders_a_pixel -- --ignored`.

On the phase 0 reference machine, the headless Chromium workload in `scripts/benchmarks/planet-mesh-browser.ts` measured one 16³ planar region at p50 5.8 ms and p95 9.1 ms for meshing (20 samples after five warmups). Its 2,048 triangles/6,144 unshared vertices used 270,336 semantic bytes and 860,160 canonical vertex/index bytes. `scripts/benchmarks/planet-mesh-native.ts`, using a debug native library, measured p50 13.6 ms and p95 17.1 ms for mesh construction, SDK packing, flush and collider rebuild combined. These are single-run CPU measurements without GPU completion; they are not low-end results and indicate that optimization and scheduling are necessary.

The browser pixel fixture `scripts/benchmarks/planet-render-browser.ts` tests the actual host adapter through the browser/WASM SDK: it compares screenshots before and after excavation and region removal, checks raycasts and spherecasts after the edit, and checks that the removed region no longer collides. Build the release `galfus-browser` WASM target first; the matching `wasm-bindgen` CLI is required. Headless Chromium uses the repository's SwiftShader/Vulkan WebGPU flags. On the reference machine, a run changed 3,034 pixels after editing and 15,239 after removal, out of 65,536; ray distance changed from 2 to 3. These pixel counts validate this fixture, not rendering performance or other browser/GPU combinations.

The two-phase CPU fixture `bun scripts/benchmarks/planet-phase-browser.ts` runs 8,192 cells with two solute carriers and measures an additional secondary-phase mesh in headless Chromium. One reference run measured p95 90.9 ms for a bulk plus separation cycle, a 36.4 ms secondary mesh, and maximum liquid/phase/solute mass drift 1.25e-14. The cutoff was disabled in that run. It excludes GPU upload and rendering and is not a low-end measurement. This exceeds the provisional 4 ms simulation target; smaller groups and optimization must be evaluated.

## Conservative dynamic compaction

`CompactionSimulation` applies a caller-supplied list of compaction targets to the solid cells in a scheduler lease. It scales the integer occupancy to preserve `occupancy × effective density`. The entire batch is refused if the target cannot be represented without changing mass, exceeds solid/free-liquid capacity, reduces pore capacity below trapped liquid, or violates another registered solid guard. This is a bounded rejection policy: it does not redistribute solid, displace liquid, or maintain a hidden reservoir. In particular, many small changes cannot be represented by the current 8-bit occupancy and must be retried with a representable target or a future displacement/residual model. Ordinary `world.setCell` remains a low-level editing operation and does not promise mass-conserving compaction.

Register all affected chunks as active or reduced, enqueue their coordinates, and pass the claimed lease plus the original changes to `compaction.step(scheduler, lease, changes)`. The caller retains the changes while queued; stale leases are requeued without publication, and rejected jobs are retried until cancelled with `scheduler.cancel(jobId)`. Paused or omitted regions remain closed. `maxChangesPerStep` bounds a batch. `scheduler.stats()` reports counts of active, reduced and paused regions, queued and in-flight jobs, capacity and tick; it does not estimate lag in seconds or classify every reason a job is blocked. Revisions guard publication, and edited or pinned chunks cannot be evicted.

The phase 9 workload in `scripts/benchmarks/planet-phase9-browser.ts` exercises 1,048,576 resident cells and 131,072 active cells, with porous solid, two liquid phases, sediment, solute and a secondary permeability cutoff. On the reference machine, five measured cycles after one warmup produced p50 409.7 ms and p95 600.5 ms; the initial version measured p95 1,524.3 ms. This is a small single-run sample, excludes reaction/erosion jobs, compaction, editing, GPU rendering, uploads, physics and peak JS/GC memory, and is not a low-end-device measurement. It does not meet the provisional p95 4 ms budget, so phase 9 and the overall foundation remain open. See [phase 9 measurements and follow-up](../../docs/planet-phase-9.md).

`LiquidOptions.maxCachedFaces` limits the number of face proposals cached for each bulk or porous step (default 65,536; maximum 1,048,576). Set it to zero to disable caching. When the limit is reached, the solver recomputes proposals from the original snapshot; both paths preserve transfer order. This is a limit on proposal count, not on JS heap bytes, and the proposal arrays are excluded from `lastTemporaryBytes`. Empty face masks avoid unnecessary candidate evaluation, but all leased cells still incur snapshot and bookkeeping costs.

`LiquidOptions.minTransfer` optionally suppresses individual bulk, pore and density-exchange transfers at or below a cell-volume fraction. It defaults to zero. Suppressed liquid and all its components remain in the source cell; the threshold can leave small gradients and trapped residuals indefinitely and therefore changes gameplay. Tune it for the intended cell scale instead of treating it as physical accuracy. `liquid.stats()` exposes resident wet free and pore cell counts alongside the last leased cell count.

## Streamed planets

Use `attachPlanet(runtime, realm, options)` to render a streamed world. The connection owns the source of voxel data. The attachment owns the client meshing workers and the geometry resources it creates. Simulation and meshing run in separate workers for the local connection. The realm stages ready geometry in `preRender`.

```ts
import {
  attachPlanet,
  createLocalPlanetConnection,
  type PlanetAuthorityConfig
} from '@galfus/planet';

const config: PlanetAuthorityConfig = {
  materials: [
    {
      id: 1,
      name: 'soil',
      density: 1.2,
      hardness: 1,
      porosity: 0,
      permeability: 0,
      compaction: { density: 1, porosity: 1, hardness: 1, permeability: 1 }
    }
  ],
  generator: { type: 'flat', materialId: 1, height: 0, compactionDepth: 2 },
  chunkSize: 8,
  cellSize: 0.5,
  maxChunks: 16,
  bounds: { min: [-1, -1, -1], max: [0, 0, 0] },
  simulationRegions: [[0, 0, 0]],
  liquid: { stepSeconds: 0.1, gravity: { type: 'constant', vector: [0, -1, 0] } },
  scheduler: { maxPending: 1 }
};

const planet = await attachPlanet(runtime, realm, {
  connection: createLocalPlanetConnection(config),
  surfaces: {
    solid: { materialId, mesh: { smoothing: 0.35 } },
    primary: { color: [0.05, 0.35, 0.7, 0.9], mesh: { solidMeshOptions: { smoothing: 0.35 } } }
  }
});
planet.setRegions([
  [0, 0, 0],
  [-1, 0, 0]
]);
runtime.start();

// During teardown, await planet.dispose() before runtime.dispose().
```

Set `surfaces.solid.colliders` to create fixed terrain colliders whose shape is committed along with the visual mesh. Call `setRegions` when the visible chunk set changes. The attachment adds the mesher's sampling halo to each subscription and releases chunks that leave it. List nearer regions first. Finite worlds can declare inclusive chunk `bounds`; chunks beyond those bounds are known air. `simulationRegions` is chosen by the authority and can cover areas outside a player's view. Sources may register their own authority worker via `createLocalPlanetConnection(config, { createWorker })` and `servePlanetAuthorityWorker`. The demos use this entry point for their inlets and pumps. On bundlers that require an explicit worker entry, use the connection's `createWorker` option and the attachment's `createMeshWorker` option. The corresponding entry points call `servePlanetAuthorityWorker` and `servePlanetMeshWorker`.

`request` sends commands to the authority. `whenReady` resolves when mesh results are available for the current view. The realm can publish them on subsequent frames. Use `on('ready', callback)`, `on('state', callback)` and `on('error', callback)` for notifications. `stats` reports the published revision, last meshing and publication times, local replica-to-publication latency and geometry counts. A subscription is limited to 4,096 chunks including the halo. Each consumer acknowledges received state and the renderer acknowledges staged mesh groups. The authority coalesces state behind a slow consumer, and the mesh worker allows one group to await renderer acknowledgement. The attachment keeps the previous surfaces visible until the replacement group is staged. Its frame budget controls staging, with at least one geometry processed when a group is pending. `meshBuffers: 'shared'` reuses a shared buffer where available. Transferable buffers are the default.

### Connections

- `createLocalPlanetConnection(config)` starts an authority worker in the host process.
- `createRemotePlanetConnection({ url, worldId })` subscribes over binary WebSocket frames. Reconnection starts with fresh snapshots for the requested chunks. An edit whose reply was lost is reported as unacknowledged. Add session authentication in the hosting application's WebSocket upgrade policy.
- `createReplayPlanetConnection({ world, batches })` advances a recording on acknowledgement. It reuses the same replica and mesher as the other strategies.

The remote host can run the authority in its own worker. For example, a Bun host can expose one authority to multiple connections. Authorize commands at the server using the player's authenticated session and game permissions. Omitting the authorization callback makes subscriptions read-only.

```ts
import { createPlanetSocketHandler, createWorkerPlanetAuthority } from '@galfus/planet';

const authority = await createWorkerPlanetAuthority(config);
const handler = createPlanetSocketHandler(authority, { worldId: 'lake' });
const server = Bun.serve({
  fetch(request, server) {
    if (server.upgrade(request)) return;
    return new Response(null, { status: 426 });
  },
  websocket: { message: handler.message, close: handler.close }
});

// During teardown, stop the server and await authority.dispose().
```

A stream sends a chunk snapshot first, then revisioned patches for changed cells. Cells carry solid material, occupancy and compaction plus liquid amount and flow for each phase. The client requests a fresh snapshot when a patch's base revision is unavailable. The worker reads a consistent copy of the subscribed chunks for each mesh group. Buffers sent by the publisher are separate from the authoritative simulation buffers.

`meshUpdatesPerSecond` defaults to 5. Mesh builds and visible swaps are spaced at least 200 ms apart at that rate. The first group can build as soon as its chunks are available. Subsequent builds wait for the previous swap and capture the latest available replica. Simulation and incoming cell patches continue at the source's cadence, and changes between builds are coalesced. Set the option to `0` to allow meshing as fast as the workers and renderer can process it.

The attachment uses up to four mesh workers by default, based on the number of logical processors. Set `meshWorkers` to override this with a value from 1 to 8. If you supply `createMeshWorker`, return a fresh worker each time. Workers share jobs from the same world revision and publish one coherent group. Liquid sampling is limited to the region influenced by wet cells, including the smoothing and contact halo. In unlimited mode, the workers can prepare one replacement while the renderer stages the previous group. The acknowledgement still gates publication and shared buffer reuse. The default frame budget stages up to eight geometry uploads or 2 ms of work, with at least one upload when needed. Empty chunks consume no geometry uploads.

Run `bun scripts/benchmarks/planet-stream-native.ts` to measure the headless lake's frame publication and realm flush, mesh group duration, time between visible updates, and latency from the local replica to publication. Pass `--mesh-hz=0` to remove the mesh rate limit, `--workers=1` to compare with serial meshing or `--shared` to measure shared buffers. These measurements exclude GPU completion and network latency.

## Low-level worker-owned world

A dedicated worker can own one authoritative in-memory world, its liquid phases, solutes, sediment and scheduler. Put this entry in the worker bundle:

```ts
import { servePlanetWorker } from '@galfus/planet';
import type { PlanetWorkerPort } from '@galfus/planet';

servePlanetWorker(globalThis as unknown as PlanetWorkerPort);
```

On the main thread, create the worker using the application's bundler and pass it to `PlanetWorkerClient`. Initialize it with serializable material definitions, a built-in flat/sphere generator, world limits, liquid options, optional phase and component options, and scheduler limits. Each subsequent command is explicit:

```ts
import { PlanetWorkerClient, PlanetWorkerRealmAdapter } from '@galfus/planet';
import type { PlanetWorkerConfig } from '@galfus/planet';

const config: PlanetWorkerConfig = {
  materials: [
    {
      id: 1,
      name: 'soil',
      density: 1,
      hardness: 1,
      porosity: 0.4,
      permeability: 0.5,
      compaction: { density: 1.2, hardness: 1.5, porosity: 0.5, permeability: 0.25 }
    }
  ],
  generator: { type: 'flat', materialId: 1, height: 0, compactionDepth: 16 },
  chunkSize: 16,
  cellSize: 1,
  maxChunks: 64,
  liquid: { stepSeconds: 0.05, gravity: { type: 'constant', vector: [0, -1, 0] } },
  scheduler: { maxPending: 2 }
};
const worker = new Worker(new URL('./planet-worker.ts', import.meta.url), { type: 'module' });
// `realm` is a bound Realm3D and `materialId` is a material owned by the application.
const client = new PlanetWorkerClient(worker);
await client.request({ kind: 'init', config });
await client.request({ kind: 'mode', coord: [0, 0, 0], mode: 'active' });
await client.request({
  kind: 'liquid',
  phase: 'primary',
  compartment: 'free',
  operation: 'add',
  position: [0, 1, 0],
  amount: 0.5
});
await client.request({ kind: 'step', simulation: 'liquid', regions: [[0, 0, 0]] });
const cell = await client.request({ kind: 'cell', position: [0, 1, 0], materialIds: [1] });
const adapter = new PlanetWorkerRealmAdapter(
  client,
  realm,
  materialId,
  config.chunkSize ?? 16,
  config.cellSize ?? 1
);
adapter.addRegion([0, 0, 0]);
await adapter.sync();
// After each relevant edit or simulation step, call await adapter.sync() again.
```

`PlanetWorkerClient` permits exactly one request in flight and rejects another with code `busy`; it does not accumulate an unbounded message queue. Each command except `init` and `stats` carries the latest world revision observed by that client. The runtime rejects a mismatched revision with `stale` before applying the command. On a stale response, the client records the worker's current revision; inspect the new state and decide whether to retry. `isCurrent(revision)` is false while a request is in flight and checks only revisions observed by this client. Use one client as the sole owner of the worker; it cannot detect unobserved messages sent by another controller.

Commands support region modes and unregistering, solid edits, free/pore sources and sinks for either phase, agitation, sediment and solute sources/sinks, and explicit liquid/phase/sediment/solute/compaction jobs. A job advances one scheduler tick and is atomic for its leased region group. A paused group returns `{ committed: false, blocked: true }` and is not kept in a hidden queue. A failed job is cancelled after its simulation rollback; the host retains its command and decides whether to retry. Separate edit commands are not an atomic batch. `stats` reports totals and scheduler state, and `cell` can request up to 256 per-material inventories. `chunk` and `mesh` send copies through transferable buffers; existing worker-owned arrays are not detached. `releaseLiquidChunk` releases drained liquid buffers and derived phase flow; then `releaseChunk` can release an unedited, unpinned chunk. Dry component residue, active regions and edited chunks remain protected. There is no automatic streaming, persistence, background tick or cross-worker shared world.

`PlanetWorkerRealmAdapter` publishes worker meshes using ordinary Realm3D resources. The caller owns its material, realm and worker. `surface: 'solid'` creates a fixed TriMesh collider; `primary` and `secondary` publish liquid geometry without colliders. `solid` configures terrain mesh options, while `liquid` configures liquid mesh options. Direct worker mesh commands accept the corresponding `solidOptions` and `options` fields. For animated liquid material, configure `LIQUID_FLOW_EFFECT` and its UV channels as described above. `materialColors` supplies serializable solid vertex colors. The constructor's chunk and cell sizes must match the worker configuration. It conservatively republishes all managed regions when it observes a new world revision, checks the mesh revision again before publication, and retains failed work for retry. `stats()` reports pending regions, mesh round-trip time and main-thread SDK upload time/bytes; it does not measure GPU completion. `removeRegion` stages removal; call `await sync()` to flush it. Dispose the adapter when no sync is in flight. It does not register or pin simulation regions: use `mode`/`unregister` separately.

Custom generators must be bundled in the worker rather than transferred as functions: pass `{ generators: { name: factory } }` to `servePlanetWorker`, then initialize with `generator: { type: 'custom', name, options }`; options must be structured-cloneable. The factory must return the same deterministic, side-effect-free `VoxelGenerator` required by `VoxelWorld`.

To discard the worker-owned world, await the `dispose` command, then call `client.close()` and terminate the caller-owned worker. A disposed runtime cannot be initialized again; create a new Worker for a new world so revision numbers cannot be mistaken for the previous world's snapshots. `close()` detaches listeners and rejects a pending promise but cannot cancel a command already executing in the worker. After worker failure or termination, in-memory state is lost. Browser Worker support and the application bundler's worker entry handling are required; the existing native and Node synchronous APIs remain available independently.

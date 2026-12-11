# Voxel world package: phase 0 contracts and baseline

This document closes the planning and measurement baseline for a browser-first, local, in-memory voxel world. It does not implement the package or claim a performance result for the eventual game. The detailed incremental plan is `.tmp/voxel-world-package-plan.md`; that file is temporary and untracked.

## Scope and ownership

- The initial foundation runs locally in memory. No database, on-disk format, network synchronization, or user-facing demo is required. Closing or reloading the process loses the world. An edited chunk cannot be discarded or regenerated without losing its edits; retain it or explicitly reject an operation when the configured memory limit is reached.
- Later persistence may serialize versioned binary chunk data and typed arrays to a file. Endianness, layout, validation, storage APIs, atomic writes, and compatibility must be specified then. A typed array's raw bytes alone are not a complete portable file format.
- The proposed `@galfus/planet` host package owns materials, chunks, generation, editing, simulation and scheduling. An adapter uses the existing `@galfus/engine` SDK for geometry, rendering and physics. The simulation is testable without the engine. The core remains agnostic of voxels.
- Follow existing SDK conventions: typed public APIs, explicit resource ownership, predictable errors, disposal and browser compatibility. The host allocates logical resources through the SDK and respects reserved low-level IDs. No package API is implemented by this phase.
- User-facing demos are follow-up work after the in-memory foundation is complete. Automated tests, headless fixtures and small rendering-verification fixtures are allowed and required within it.

## Initial public contract

Names below are conceptual; finalize signatures alongside implementation and preserve existing SDK conventions.

- A world accepts immutable configuration: cell scale, chunk size, generator, material registry, gravity policy, memory limits and simulation settings. Creation validates all values. It owns chunk state until explicit disposal.
- A material registry assigns stable host identifiers and validates properties and interactions. Undefined materials and invalid parameters produce explicit errors. Default material is configurable; no real-world unit is implied for gameplay coefficients.
- World operations query, add or remove solid, request a region, advance a fixed simulation step, inspect revisions and statistics, and dispose resources. Operations report out-of-capacity and invalid input rather than silently dropping state. Unloaded/unallocated data behavior must be explicit; generating a never-edited chunk is distinct from discarding an edited one.
- A renderer adapter subscribes to changed revisions, builds meshes and manages models and colliders through `Realm3D`. Every asynchronous result is checked against the current revision. Each geometry update is atomic with its colliders but multi-chunk publication is not atomic; expose lag/failure and recover affected regions. Flush before physics/query when immediate publication is needed.
- Use integer cell and chunk coordinates; negative coordinates use floor division and nonnegative local indices. Cell positions and mesh vertices are local to chunks. Define a `+Y` up constant-gravity policy and configurable radial gravity including the center. Host global coordinates may use JS numbers; precision/rebasing for large planets requires later integration tests.
- A fixed-step simulation is driven by the caller; a provisional 20 Hz is for performance scenarios, not a guarantee. Active regions may be paused with an observable backlog. Never publish a partial transfer step across chunks.

## Data model and numerical rules

- Start evaluation at 16³ cells per chunk; compare 32³ under representative editing and meshing workloads before fixing a default. Cell scale is configurable. One predominant solid material and an occupancy value define each cell; mixed solids need conservative overflow, a deferred operation, or an explicit rejection.
- Initial compaction is supplied by a depth/material rule; density, porosity, permeability and hardness are derived from material parameters and compaction. Dynamic compaction is separate and must account for displaced materials.
- Pore capacity lies inside solid bulk; free liquids occupy only the remaining volume. The simulation never discards overflow or permits negative mass. Solid quantities determine simulation state; the smooth surface is reconstructed from them, with measured visual volume error.
- Later liquid cells support 3D flow vectors derived from committed face transfers; flow space, normalization, zero behavior and sampling must be documented. Different immiscible phases may require different vectors. Rendering projects flow to the surface; it is not an exact physical velocity.
- For closed simulation tests, initial provisional acceptance is absolute drift at most `1e-6` gameplay mass units plus relative drift at most `1e-5` of initial material mass over 10,000 fixed steps, per material. Test sources/sinks separately, include pending transfers, and sum with JS number precision. These are test thresholds, not guarantees of physical accuracy; revisit before the first solver if its numeric ranges make them unsuitable.
- Material IDs, cell layout and snapshot consistency must support a future binary format, without implementing persistence now. If compact formats are used, test quantization and define overflow handling; never assume byte-for-byte portability of a raw typed array.

## Representative performance goals

Reference machine observed: AMD Ryzen 7 5700X, 8 cores/16 threads, approximately 15 GiB reported RAM, NVIDIA GeForce GTX 750 Ti. The experiment below measures CPU JavaScript in headless Chromium; it does not use the GPU. The machine was under normal shared load, so results are indicative, not controlled benchmarks.

The weaker target is initially a **test profile**, not a measured claim: 4 CPU cores, 8 GiB RAM and integrated-class graphics, browser WebGPU where available, 1280×720, 30 frames/s. Acquire or identify a real weaker device and record browser, OS, GPU, power mode, thermal state and workload before declaring support. CPU throttling in developer tools can supplement but not replace device testing.

Provisional budgets for a future complete scenario on that weaker device: 20 Hz simulation; p95 simulation step <= 4 ms for 131,072 active cells; p95 rendered frame <= 33.3 ms over a documented scene; <= 256 MiB application-owned world working set excluding browser/GPU overhead. These are targets, not measurements. Rendering, uploads, mesh reconstruction, physics, allocations and simulation must be timed separately and together. Reassess workload and targets after the real solver and scene exist; do not change them silently to claim success.

The reference workload should include 1,048,576 resident cells, 131,072 active liquid cells, 20 fixed steps/s, a mix of solids, occupied pores, at least two liquid phases and sediment once those features exist; edit 2 adjacent chunks every second, exercise cross-chunk transfers and record p50/p95, peak memory and backlog. Compare against a solid-only case. Record material distribution, water occupancy, active radius, mesh density, collision settings and actual display resolution. A closed material-balance test is separate from timing.

## Browser layout experiment

Run `bun scripts/benchmarks/voxel-layout-browser.ts`. It launches headless Playwright Chromium and executes JavaScript on the browser main thread. It allocates 1,048,576 solid cells with 16-bit material IDs, 8-bit solid occupancy and 8-bit compaction (4 bytes/cell), plus 131,072 active cells with float32 liquid, delta and 3D flow arrays (20 bytes/active cell). It runs 20 warmup and 100 measured iterations of a synthetic one-axis local transfer within each chunk. Total drift is computed across all 120 iterations; memory counts only typed-array buffers.

Observed on the reference machine, HeadlessChrome 159.0.8154.6:

| Chunk size | Chunks / active chunks | Solid arrays | Liquid arrays | Init    | Transfer p50 / p95 | Relative drift |
| ---------- | ---------------------- | ------------ | ------------- | ------- | ------------------ | -------------- |
| 16³        | 256 / 32               | 4 MiB        | 2.5 MiB       | 14.6 ms | 0.6 / 1.2 ms       | 1.29e-7        |
| 32³        | 32 / 4                 | 4 MiB        | 2.5 MiB       | 6.9 ms  | 0.6 / 1.1 ms       | 3.18e-8        |

This is a single sequential run, with timer resolution and warmup/order effects. The two chunk sizes also imply different transfer boundaries and are not equivalent simulation outcomes. It omits cross-chunk transfers, full 3D flow, capacity/solids, multiple phases, persistence, rendering, physics, scheduler and GC overhead. It cannot establish actual solver speed or choose a production chunk size; 16³ remains the starting hypothesis for the next phase. Buffer sizes exclude JS objects and browser overhead. A 136-byte canonical renderer vertex plus index data, CPU staging, physics colliders, halos, pending work and optional composition blocks must be accounted for separately.

## Phase 0 closure and outstanding risks

The owner, provisional interfaces, coordinates, memory policy, numerical rules, workloads and provisional budgets are specified; the browser experiment is reproducible and its limitations are explicit. A real low-end device, full simulation timing, GPU completion, flow shader transport, and large-world precision remain unverified risks for later phases. Browser compatibility does not automatically establish compatibility or performance for every native transport; validate each supported SDK target separately.

# Dynamic geometry benchmark

This benchmark exercises generic editable 3D meshes through the generated SDK; it does not implement a voxel world. Its input meshes are precomputed before timing. The native runner uses Bun FFI and the browser runner uses the generated WebAssembly SDK and Chromium.

## Workload and provisional targets

- 64 independently addressable 4 × 4 unit regions, each with a 16 × 16 grid (289 vertices, 512 triangles, 45,448 bytes of vertex and index data).
- Optional physics: 64 fixed triangle-mesh colliders and four dynamic spheres. Without physics, the mesh and rendering workload is otherwise identical.
- 12 warm-up frames, followed by 36 measured frames each of idle, steady (two neighboring edits per frame), burst (16 edits), and churn (eight destroy/recreate cycles). The loop is unpaced; each physics tick simulates 1/60 second. Rendering targets an offscreen 256 × 256 texture.
- Provisional reference budgets for **CPU wall time per submitted frame**, measured at p95: 8.33 ms for idle and steady, 16.67 ms for burst and churn. These are engineering screening thresholds, not an agreed product target, and do not include a GPU completion deadline. The benchmark reports a miss rather than hiding it.

Each timing covers synchronous SDK calls: `updateMs` covers geometry submission and, in the churn phase, create/destroy operations; `physicsMs` covers a physics step; `dispatchMs` covers frame preparation and command submission; `frameMs` is their combined elapsed time. Native calls and WebAssembly copies are included. Workload mesh generation is outside the timed section. `submittedGeometryBytes` is the sum of geometry bytes passed to the SDK, **not** a measured PCIe or GPU upload counter. Percentiles use the nearest-rank method. Browser timer resolution and device scheduling can limit precision; 36 samples are a screening baseline, not a statistically robust performance guarantee.

Resource diagnostics are sampled outside the timed section after each phase and after all regions are unloaded. The benchmark checks counts, updated model bounds, a collider ray hit, and the positions of dynamic bodies. It submits rendered frames but does not read back their pixels or wait for GPU completion; the renderer's `replaced_geometry_changes_the_rendered_pixel` test separately checks that a replacement changes pixels. Memory counters are engine estimates, not process RSS or a driver-level VRAM measurement. `engineAdapter` comes from the engine's selected GPU; browser `adapter` is a separate browser API query and may be privacy-limited.

## Reproduce

From the repository root, with generated SDK prerequisites and the native toolchain installed:

```sh
bun run codegen
bun run bench:dynamic-geometry:native > .tmp/dynamic-native.json
bun scripts/benchmarks/dynamic-geometry-native.ts --no-physics > .tmp/dynamic-native-no-physics.json
bun run bench:dynamic-geometry:browser > .tmp/dynamic-browser.json
bun scripts/benchmarks/dynamic-geometry-browser.ts --no-physics > .tmp/dynamic-browser-no-physics.json
```

The browser runner requires the installed `wasm32-unknown-unknown` target, matching `wasm-bindgen` CLI and Playwright Chromium. It builds release WASM, starts a loopback server, and uses headless Chromium with WebGPU enabled. Results and reference budgets are reported in JSON on stdout; compiler output goes to stderr. Run backends separately, with no competing GPU workloads, and record CPU, GPU, driver, OS, versions, backend and build profile when comparing results.

## Recorded baseline

The native run used an NVIDIA GeForce GTX 750 Ti through Vulkan. Chromium reported WebGPU and a separate browser adapter query reported SwiftShader. The following values are p95 CPU frame-submission times in milliseconds:

| Run                      | Idle | Steady | Burst | Churn |
| ------------------------ | ---: | -----: | ----: | ----: |
| Native, with physics     | 3.71 |   5.46 |  8.64 |  6.60 |
| Native, without physics  | 3.71 |   5.46 |  4.24 |  3.87 |
| Browser, with physics    | 1.40 |   4.20 |  6.20 |  4.40 |
| Browser, without physics | 0.50 |   0.70 |  2.10 |  1.20 |

All four runs met the provisional p95 screening thresholds. The native burst's p95 update-call time was 2.02 ms with physics and 0.21 ms without physics; the workloads also differ by four dynamic bodies, so this comparison is not an isolated measurement of collider reconstruction. After churn, diagnostics reported 64 geometries and, with physics enabled, 68 models and 68 colliders. After unloading, those counts and the reported geometry CPU/GPU bytes were zero. Other engine allocations remain alive until realm and device teardown.

No buffer or collider optimization was selected: this workload did not miss the provisional thresholds, and these aggregate timings do not identify a specific bottleneck. A larger-scale workload, higher edit rate, longer sampling, hardware/browser coverage and GPU completion measurements remain follow-up work before defining product targets.

See [2026-12-04.json](results/2026-12-04.json) for the measured environment, configuration, phase statistics and resource counts. The recorded memory breakdown keeps the totals and mesh/physics categories; fresh runner output includes all categories. The reported numbers apply only to that run; repeat measurements and establish product budgets on representative target hardware before using them as release criteria.

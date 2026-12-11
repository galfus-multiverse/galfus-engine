# Editable mesh host handoff

This document describes the generic mesh and physics contract available to a separate editable-world package. Galfus does not own voxel data, chunks, world generation, edits, persistence, planet topology, gravity policy, or LOD selection. The host may implement those independently and submit ordinary 3D geometries and colliders.

## Integration fixture

[`mesh-region-handoff.ts`](../host/engine/test/fixtures/mesh-region-handoff.ts) is a synthetic, executable host-level fixture. It creates two adjacent mesh regions, edits both sides of their shared edge, checks ray and sphere queries, applies a host-computed radial force to a dynamic sphere, unloads one region, and recreates it while the other remains available. It checks failure recovery, reserved IDs, winding, normals, and vertex-color data. It is exercised through Bun FFI, Node-API, and the browser/WASM SDK. It is a contract test, not a voxel implementation.

After generating and building the native host packages, run the Bun fixture with:

```sh
bun scripts/host-sync.ts --skip-wasm --no-clean-rebuild
GALFUS_TEST_NATIVE_PHYSICS=1 bun test host/engine/test/mesh_region_handoff_native.test.ts
```

`bun run test:napi` and `GALFUS_BROWSER_TEST_HEADLESS=true bun run test:browser` also execute the same fixture through the generated Node and browser SDKs, respectively. The browser command requires the WASM target, matching wasm-bindgen CLI and Playwright Chromium. GPU pixel coverage is provided separately by `replaced_geometry_changes_the_rendered_pixel` in the Realm 3D tests.

## Resource ownership and update boundary

The host owns world state, logical resource IDs, and the decision to create, replace or destroy resources. The core owns physical GPU and physics resources. Low-level callers must not use the reserved `u32` range `4294901761..=4294967295`; the high-level `Realm3D` allocates IDs for its own resources and returns them to the host. IDs in different resource kinds are distinct namespaces where the API defines them; do not assume an entity ID is its model or geometry ID.

Use `realm.createGeometry(data)` and `realm.createModel({ geometryId, materialId }, transform)` to create a rendered region. `realm.updateGeometry(geometryId, data)` copies semantic input arrays, stages the latest replacement under the same ID, and clears that geometry's morph targets and pending model morph weights. Existing models keep their geometry references. `realm.flush()` publishes staged resources and entity changes; a normal realm sync also publishes them. A clean sync does not re-upload unchanged geometry. With a bound transport, core queries observe the last published state, not unflushed host edits. Call `flush()` before a query or physics step if immediate visibility is required; the physics wrapper only performs an automatic initial flush, not one before every step.

One geometry registration/replacement is atomic with respect to its dependent `TriMesh` shapes: the core validates and prepares all affected shapes before committing that geometry. An invalid update fails during sync, leaves the last accepted core geometry and physical shapes intact, and leaves the host replacement pending; supply valid replacement data and sync again. **A flush containing multiple geometries is not an all-or-nothing transaction.** An earlier geometry may have been committed when a later one fails. Hosts editing a shared edge must track revisions and recovery across all affected regions.

At the lower-level SDK boundary, `realm3dCreateGeometry` both registers and replaces the resource by ID, consuming the supplied interleaved vertex and index buffers synchronously and copying their contents. Existing morph targets are cleared by replacement. Native C callers must provide valid pointers and lengths for the duration of the call. The JS SDKs accept typed arrays and explicit lengths; the supported portion is copied, and out-of-range lengths are rejected by the generated wrappers.

Destroy entities and their geometry when unloading a region. Removing geometry detaches physical shapes of dependent `TriMesh` colliders; logical colliders remain registered but miss queries until matching geometry is registered again or the colliders are removed. Models referring to missing geometry remain alive but do not draw, and model AABB queries fail until geometry is present. High-level `createGeometry` allocates a new ID, so a recreated high-level region normally needs new geometry and entity references. Destroying an entity removes its owned colliders and rigid body; independent geometry/material resources must be released separately. `reset()` and `dispose()` provide realm-wide cleanup.

## Geometry and materials

The high-level semantic mesh format uses `Float32Array` positions, optional normals, UVs, tangents and linear RGBA colors, and `Uint16Array` or `Uint32Array` indices. The SDK packs these into the canonical interleaved **136-byte `Vertex3D`** format with `u32` indices. Supply finite complete attributes and indices within the vertex array. An empty vertex array is rejected; an explicit empty index array is valid and draws nothing. Omitting indices generates sequential indices. A `TriMesh` requires triangle-list topology and a complete number of triangle indices; other topologies may be used for rendering when no `TriMesh` references that geometry.

Positions in a mesh are local to its model; transforms place each region in the realm. The fixture uses +Y as up and counterclockwise triangle winding when viewed from above. The host must generate consistent shared-border positions, surface normals, tangents/UVs when needed, and material/vertex-color data. A single geometry replacement invalidates old morph targets; upload new targets and weights as appropriate. For instanced models, flush replacement morph targets before setting instanced weights, which are sent immediately. The renderer provides lighting, shadows and material effects; it does not generate topology or repair seams.

## Physics and queries

Attach fixed bodies and `triMesh` colliders to region entities, referring to either the rendered geometry or a separate collision geometry. After a successful sync, raycast and spherecast read the current registered geometry and the next physics step uses the committed Rapier shapes. Geometry removal or empty indices remove the corresponding shapes. Rebuilding many shared colliders has a CPU cost; the phase 3 benchmark includes this cost but does not establish a universal limit.

`physics.setGravity([0, 0, 0])` disables global gravity. A host can compute a direction from each body to a centre, apply a force using `physics.applyForce`, and reapply it before **each** step; forces are cleared after each physics step. Character orientation, gravity magnitude and behavior near a centre are host policy. Collider local transforms are decomposed for physics; shear and nonuniform scaling of curved shapes are approximated. Keep the simulation and render coordinate systems consistent.

## Precision, support and remaining work

The current transforms, geometry and physics use `f32`. A unit is application-defined; as coordinate magnitudes grow, available spacing grows too (at `2^24` the spacing between adjacent `f32` values is 2 units). The fixture covers coordinates within a few units of the origin. The benchmark covers a small grid of 4-unit regions; neither establishes a maximum planet size, collision precision at planetary distance, or a supported floating-origin strategy. Large worlds may need host-side higher-precision global coordinates and local/rebased render and physics coordinates, followed by integration tests of rebasing.

The measured native and browser configurations, provisional budgets, memory estimates and limitations are in [the dynamic geometry benchmark](benchmarks/dynamic-geometry.md). Results are CPU submission timings, not GPU-completion guarantees. The reference integration uses Bun FFI, Node-API and browser/WASM; the C ABI and generated language bindings expose the same lower-level operations but the full fixture is not run through every language SDK.

Stage 2 remains responsible for choosing a voxel representation, asynchronous meshing and scheduling, revision/cancellation rules, streaming, LOD and cross-LOD seams, edit consistency, persistence and reload. Larger-scale profiling, GPU completion timing, other hardware/backends, and precision/rebasing tests remain follow-up work; no product-scale performance or planet-size guarantee has been established.

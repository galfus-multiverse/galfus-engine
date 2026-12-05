import type { GalfusEngine } from '@galfus/transport-types';

const REALM = 101;
const COUNT = 64;
const DYNAMIC_BODIES = 4;
const CELLS = 16;
const WARMUP = 12;
const FRAMES = 36;
const STRIDE = 136;
// Provisional CPU submission budgets for this specific synthetic workload, in milliseconds.
const P95_BUDGET_MS = { idle: 8.33, steady: 8.33, burst: 16.67, churn: 16.67 } as const;
type Sample = { updateMs: number; physicsMs: number; dispatchMs: number; frameMs: number };

function mesh(height: number) {
  const side = CELLS + 1;
  const vertices = new Uint8Array(side * side * STRIDE);
  const view = new DataView(vertices.buffer);
  for (let z = 0; z < side; z++)
    for (let x = 0; x < side; x++) {
      const offset = (z * side + x) * STRIDE;
      view.setFloat32(offset, (x / CELLS) * 4 - 2, true);
      view.setFloat32(offset + 4, height, true);
      view.setFloat32(offset + 8, (z / CELLS) * 4 - 2, true);
      view.setFloat32(offset + 16, 1, true);
      view.setFloat32(offset + 40, 1, true);
      view.setFloat32(offset + 52, 1, true);
      for (let c = 0; c < 4; c++) view.setFloat32(offset + 56 + c * 4, 1, true);
    }
  const indices = new Uint32Array(CELLS * CELLS * 6);
  let i = 0;
  for (let z = 0; z < CELLS; z++)
    for (let x = 0; x < CELLS; x++) {
      const a = z * side + x;
      indices.set([a, a + side, a + 1, a + 1, a + side, a + side + 1], i);
      i += 6;
    }
  return { vertices, indices };
}

function stats(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)]!;
  return {
    mean: values.reduce((a, b) => a + b, 0) / values.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    max: sorted.at(-1)
  };
}

/** Shared native/browser workload. Platform and GPU device must already be initialized. */
export function runDynamicGeometryBenchmark(engine: GalfusEngine, withPhysics = true) {
  const variants = [mesh(0), mesh(-0.5)];
  const bytesPerMesh = variants[0]!.vertices.byteLength + variants[0]!.indices.byteLength;
  const current = Array<number>(COUNT).fill(0);
  let frame = 0;
  engine.realm3dCreate(REALM);
  engine.multiverseCreateTarget(101, { kind: { type: 'texture', width: 256, height: 256 } });
  engine.realm3dCreateCamera(
    REALM,
    1,
    { fovY: 60, near: 0.1, far: 200, cameraSlot: 0 },
    { position: [0, 35, 35] }
  );
  engine.realm3dSetCameraLookAt(REALM, 1, { target: [0, 0, 0], up: [0, 1, 0] });
  engine.realm3dCreateMaterial(REALM, 1, { baseColor: [0.6, 0.7, 0.4, 1] });
  if (withPhysics) engine.realm3dEnablePhysics(REALM, 0, -9.81, 0);
  engine.multiverseCreateInvocation(101, {
    realmId: REALM,
    targetId: 101,
    cameraSlot: 0,
    viewport: { width: { vw: 100 }, height: { vh: 100 } },
    enabled: true
  });
  const upload = (index: number) => {
    const m = variants[current[index]!]!;
    engine.realm3dCreateGeometry(
      REALM,
      index + 1,
      3,
      m.vertices,
      m.vertices.byteLength,
      m.indices,
      m.indices.length
    );
  };
  const create = (index: number) => {
    const id = index + 1;
    upload(index);
    engine.realm3dCreateModel(
      REALM,
      id,
      { geometryId: id, materialId: 1 },
      { position: [((index % 8) - 3.5) * 4, 0, (Math.floor(index / 8) - 3.5) * 4] }
    );
    if (withPhysics) {
      engine.realm3dAttachRigidbody(REALM, id, { bodyType: 'fixed' });
      engine.realm3dCreateCollider(REALM, id, id, { shape: { type: 'triMesh', geometryId: id } });
    }
  };
  const destroy = (index: number) => {
    const id = index + 1;
    if (withPhysics) {
      engine.realm3dDestroyCollider(REALM, id);
      engine.realm3dRemoveRigidbody(REALM, id);
    }
    engine.realm3dDestroyModel(REALM, id);
    engine.realm3dDestroyGeometry(REALM, id);
  };
  for (let i = 0; i < COUNT; i++) create(i);
  if (withPhysics) {
    for (let i = 0; i < DYNAMIC_BODIES; i++) {
      const id = 1000 + i;
      engine.realm3dCreateModel(
        REALM,
        id,
        { geometryId: 1, materialId: 1, active: false },
        { position: [(i - 1.5) * 3, 3, 0] }
      );
      engine.realm3dAttachRigidbody(REALM, id, { bodyType: 'dynamic', mass: 1 });
      engine.realm3dCreateCollider(REALM, id, id, {
        shape: { type: 'sphere', radius: 0.5 },
        layer: 2
      });
    }
  }
  engine.multiverseResolve();
  const dispatch = () => engine.multiverseDispatch(++frame, 1 / 60);
  const details = () => {
    const snapshot = engine.diagnosticsSnapshot(0);
    const report = snapshot.resources as any;
    const realm = report?.multiverse?.realms?.[REALM]?.details;
    if (!realm) throw new Error('Realm diagnostics are unavailable');
    return realm;
  };
  for (let i = 0; i < WARMUP; i++) {
    if (withPhysics) engine.realm3dStepPhysics(REALM, 1 / 60);
    dispatch();
  }
  const phases: Record<string, unknown> = {};
  for (const [name, edits] of [
    ['idle', 0],
    ['steady', 2],
    ['burst', 16],
    ['churn', 8]
  ] as const) {
    const samples: Sample[] = [];
    let uploaded = 0;
    for (let tick = 0; tick < FRAMES; tick++) {
      const start = performance.now();
      for (let n = 0; n < edits; n++) {
        const index = (tick * 2 + n) % COUNT;
        current[index] = 1 - current[index]!;
        if (name === 'churn') {
          destroy(index);
          create(index);
        } else upload(index);
        uploaded += bytesPerMesh;
      }
      const afterUpdate = performance.now();
      if (withPhysics) engine.realm3dStepPhysics(REALM, 1 / 60);
      const afterPhysics = performance.now();
      dispatch();
      const end = performance.now();
      samples.push({
        updateMs: afterUpdate - start,
        physicsMs: afterPhysics - afterUpdate,
        dispatchMs: end - afterPhysics,
        frameMs: end - start
      });
    }
    const resources = details();
    if (
      resources.geometries !== COUNT ||
      resources.models !== COUNT + (withPhysics ? DYNAMIC_BODIES : 0) ||
      resources.colliders !== (withPhysics ? COUNT + DYNAMIC_BODIES : 0) ||
      (withPhysics && resources.physics.colliders !== COUNT + DYNAMIC_BODIES)
    ) {
      throw new Error(`Resource counts diverged after ${name}`);
    }
    const frameMs = stats(samples.map((s) => s.frameMs));
    phases[name] = {
      submittedGeometryBytes: uploaded,
      sumFrameMs: samples.reduce((total, sample) => total + sample.frameMs, 0),
      provisionalP95BudgetMs: P95_BUDGET_MS[name],
      withinProvisionalBudget: frameMs.p95 <= P95_BUDGET_MS[name],
      resources: {
        geometries: resources.geometries,
        models: resources.models,
        colliders: resources.colliders,
        physicsColliders: resources.physics?.colliders ?? 0,
        geometryCpuBytes: resources.geometriesCpuBytes,
        geometryGpuBytes: resources.geometriesGpuBytes
      },
      updateMs: stats(samples.map((s) => s.updateMs)),
      physicsMs: stats(samples.map((s) => s.physicsMs)),
      dispatchMs: stats(samples.map((s) => s.dispatchMs)),
      frameMs
    };
  }
  // Compare the last submitted geometry against bounds and a collision query at the centre of a region.
  const expected = current[0] ? -0.5 : 0;
  const bounds = engine.realm3dGetModelAabb(REALM, 1);
  if (Math.abs(bounds.min[1] - expected) > 1e-5)
    throw new Error('Geometry bounds did not follow the last update');
  if (withPhysics) {
    const hits = JSON.parse(engine.realm3dRaycast(REALM, -14, 5, -14, 0, -1, 0, 10, 0xffffffff));
    if (
      !hits.some(
        (hit: { colliderId: number; distance: number }) =>
          hit.colliderId === 1 && Math.abs(hit.distance - (5 - expected)) < 0.01
      )
    )
      throw new Error('Collider did not follow the last update');
    const step = JSON.parse(engine.realm3dStepPhysics(REALM, 1 / 60));
    for (let i = 0; i < DYNAMIC_BODIES; i++) {
      const pose = step.poses.find((item: number[]) => item[0] === 1000 + i);
      if (!pose || !Number.isFinite(pose[2]) || pose[2] < -2 || pose[2] > 4) {
        throw new Error('A dynamic body did not remain on the mesh regions');
      }
    }
  }
  const beforeUnload = engine.diagnosticsSnapshot(0);
  const gpuDiagnostics = (beforeUnload.resources as any)?.multiverse?.gpu;
  if (!gpuDiagnostics?.adapterBackend)
    throw new Error('Selected GPU backend is absent from diagnostics');
  if (withPhysics) {
    for (let i = 0; i < DYNAMIC_BODIES; i++) {
      const id = 1000 + i;
      engine.realm3dDestroyCollider(REALM, id);
      engine.realm3dRemoveRigidbody(REALM, id);
      engine.realm3dDestroyModel(REALM, id);
    }
  }
  for (let i = 0; i < COUNT; i++) destroy(i);
  dispatch();
  const afterUnload = engine.diagnosticsSnapshot(0);
  const remaining = (afterUnload.resources as any)?.multiverse?.realms?.[REALM]?.details;
  if (
    !remaining ||
    remaining.geometries !== 0 ||
    remaining.models !== 0 ||
    remaining.colliders !== 0 ||
    (withPhysics && (remaining.physics.colliders !== 0 || remaining.physics.rigidBodies !== 0))
  ) {
    throw new Error('Resources remained after unload');
  }
  engine.multiverseDestroyInvocation(101);
  engine.realm3dDestroy(REALM);
  engine.multiverseDestroyTarget(101);
  return {
    engineAdapter: {
      name: gpuDiagnostics.adapterName,
      backend: gpuDiagnostics.adapterBackend,
      deviceType: gpuDiagnostics.adapterDeviceType,
      driver: gpuDiagnostics.adapterDriver
    },
    configuration: {
      count: COUNT,
      cellsPerSide: CELLS,
      verticesPerMesh: (CELLS + 1) ** 2,
      trianglesPerMesh: CELLS * CELLS * 2,
      bytesPerMesh,
      warmupFrames: WARMUP,
      framesPerPhase: FRAMES,
      withPhysics,
      dynamicBodies: withPhysics ? DYNAMIC_BODIES : 0,
      renderSize: [256, 256],
      fixedDt: 1 / 60
    },
    phases,
    beforeUnload: { memory: beforeUnload.memory, resources: beforeUnload.resources },
    afterUnload: { memory: afterUnload.memory, resources: afterUnload.resources },
    correctness: withPhysics
      ? 'bounds, collider query and dynamic body positions matched; frame dispatch completed'
      : 'bounds matched; frame dispatch completed (physics disabled)'
  };
}

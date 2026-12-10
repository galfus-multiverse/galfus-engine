import { type Collider3DComponent, createRuntime, type Mesh3DComponent } from '@galfus/engine';
import { createBunTransport } from '@galfus/transport-bun';
import { expect, test } from 'bun:test';
import { attachPlanet, createLocalPlanetConnection, type PlanetAuthorityConfig } from '../src';

const run = process.env.GALFUS_TEST_NATIVE_PHYSICS === '1' ? test : test.skip;

const config: PlanetAuthorityConfig = {
  chunkSize: 4,
  maxChunks: 2,
  simulationRegions: [],
  bounds: { min: [0, 0, 0], max: [1, 0, 0] },
  generator: { type: 'flat', materialId: 1, height: 1, compactionDepth: 1 },
  materials: [
    {
      id: 1,
      name: 'soil',
      density: 1,
      hardness: 1,
      porosity: 0,
      permeability: 0,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    }
  ],
  liquid: { stepSeconds: 0.1, gravity: { type: 'constant', vector: [0, -1, 0] } },
  scheduler: { maxPending: 1 }
};

run(
  'parallel workers coalesce cell edits under the default mesh rate and frame budget',
  async () => {
    const runtime = createRuntime(createBunTransport({ headless: true }));
    const realm = runtime.createRealm3D();
    const planet = await attachPlanet(runtime, realm, {
      connection: createLocalPlanetConnection(config),
      surfaces: { primary: {} },
      maxUploadsPerFrame: 1,
      meshWorkers: 2,
      meshBuffers: 'shared'
    });
    try {
      await planet.request({ kind: 'pause', paused: true });
      for (const x of [2, 3, 4, 5])
        await planet.request({
          kind: 'liquid',
          operation: 'add',
          phase: 'primary',
          compartment: 'free',
          position: [x, 1, 1],
          amount: 0.7
        });
      planet.setRegions([
        [0, 0, 0],
        [1, 0, 0]
      ]);
      await planet.whenReady();
      expect(planet.stats().pendingGeometries).toBe(2);
      // Update both chunks while the first shared group still waits for upload.
      for (const x of [3, 4])
        await planet.request({
          kind: 'liquid',
          operation: 'add',
          phase: 'primary',
          compartment: 'free',
          position: [x, 1, 1],
          amount: 0.25
        });
      realm.world.stepPreRender({ dt: 0, time: 0, frameId: 1 });
      realm.flush();
      expect(planet.stats().pendingGeometries).toBe(1);
      expect(realm.world.query('Mesh3D')).toHaveLength(0);
      const firstSwapStarted = performance.now();
      realm.world.stepPreRender({ dt: 0, time: 0, frameId: 2 });
      realm.flush();
      expect(realm.world.query('Mesh3D')).toHaveLength(2);
      expect(planet.stats().geometries).toBe(2);
      const revision = planet.stats().revision;
      let frameId = 2;
      for (let i = 0; i < 200 && planet.stats().revision === revision; i++) {
        await Bun.sleep(5);
        realm.world.stepPreRender({ dt: 0, time: 0, frameId: ++frameId });
        realm.flush();
        expect(realm.world.query('Mesh3D')).toHaveLength(2);
      }
      expect(planet.stats().revision).toBe(revision + 2);
      expect(performance.now() - firstSwapStarted).toBeGreaterThanOrEqual(200);
      planet.setRegions([[1, 0, 0]]);
      realm.world.stepPreRender({ dt: 0, time: 0, frameId: ++frameId });
      realm.flush();
      expect(realm.world.query('Mesh3D')).toHaveLength(1);
    } finally {
      await planet.dispose();
      expect(realm.world.query('Mesh3D')).toHaveLength(0);
      runtime.dispose();
    }
  },
  15000
);

run(
  'dry chunks become ready in one frame without consuming geometry uploads',
  async () => {
    const runtime = createRuntime(createBunTransport({ headless: true }));
    const realm = runtime.createRealm3D();
    const planet = await attachPlanet(runtime, realm, {
      connection: createLocalPlanetConnection(config),
      surfaces: { primary: {} },
      maxUploadsPerFrame: 1,
      meshWorkers: 2
    });
    try {
      planet.setRegions([
        [0, 0, 0],
        [1, 0, 0]
      ]);
      await planet.whenReady();
      expect(planet.stats().pendingGeometries).toBe(2);
      realm.world.stepPreRender({ dt: 0, time: 0, frameId: 1 });
      realm.flush();
      expect(planet.stats().pendingGeometries).toBe(0);
      expect(planet.stats().geometries).toBe(0);
    } finally {
      await planet.dispose();
      runtime.dispose();
    }
  },
  15000
);

run(
  'streamed terrain keeps the fixed collider on the displayed geometry after an edit',
  async () => {
    const runtime = createRuntime(createBunTransport({ headless: true }));
    const realm = runtime.createRealm3D();
    const { materialId } = realm.createMaterial({ baseColor: [1, 1, 1, 1] });
    const planet = await attachPlanet(runtime, realm, {
      connection: createLocalPlanetConnection(config),
      surfaces: { solid: { materialId, colliders: true } }
    });
    try {
      planet.setRegions([[0, 0, 0]]);
      await planet.whenReady();
      realm.world.stepPreRender({ dt: 0, time: 0, frameId: 1 });
      realm.flush();
      const [entity] = realm.world.query('Collider3D');
      expect(entity).toBeDefined();
      const collider = realm.world.getComponent<Collider3DComponent>(entity!, 'Collider3D')!;
      const model = realm.world.getComponent<Mesh3DComponent>(entity!, 'Mesh3D')!;
      const old = collider.getShapes()[0]!;
      const revision = planet.stats().revision;
      await planet.request({
        kind: 'solid',
        operation: 'remove',
        position: [1, 0, 1],
        amount: 255
      });
      for (let i = 0; i < 200 && planet.stats().revision === revision; i++) {
        await Bun.sleep(5);
        realm.world.stepPreRender({ dt: 0, time: 0, frameId: 2 + i });
        realm.flush();
      }
      expect(planet.stats().revision).toBeGreaterThan(revision);
      expect(collider.getShapes()).toHaveLength(1);
      const [updated] = collider.getShapes();
      expect(updated!.colliderId).toBe(old.colliderId);
      expect(updated!.shape).not.toEqual(old.shape);
      expect(updated!.shape).toEqual({ type: 'triMesh', geometryId: model.geometryId });
    } finally {
      await planet.dispose();
      runtime.dispose();
    }
  },
  15000
);

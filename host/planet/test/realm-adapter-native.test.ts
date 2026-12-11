import { describe, expect, test } from 'bun:test';
import { Realm3D } from '@galfus/engine';
import { createBunTransport } from '@galfus/transport-bun';
import {
  createFlatGenerator,
  MaterialRegistry,
  PlanetRealmAdapter,
  PlanetScheduler,
  VoxelWorld
} from '../src';

const native = process.env.GALFUS_TEST_NATIVE_PHYSICS === '1' ? describe : describe.skip;
native('planet Realm3D adapter', () => {
  test('publishes, edits, recovers a partial flush, rebases and releases meshes and colliders', () => {
    const transport = createBunTransport({ headless: true });
    const realm = new Realm3D(982);
    realm.bindEngine(transport.engine);
    const materials = new MaterialRegistry([
      {
        id: 1,
        name: 'soil',
        density: 1,
        hardness: 1,
        porosity: 0.5,
        permeability: 0.5,
        compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
      }
    ]);
    const world = new VoxelWorld({
      materials,
      generator: createFlatGenerator({ materialId: 1, height: 0, compactionDepth: 10 }),
      chunkSize: 4,
      maxChunks: 8
    });
    const materialId = realm.createMaterial({ baseColor: [1, 1, 1, 1] }).materialId;
    const adapter = new PlanetRealmAdapter(world, realm, materialId);
    try {
      adapter.addRegion([0, -1, 0]);
      adapter.addRegion([1, -1, 0]);
      adapter.sync();
      const hit = (x: number) => realm.raycast([x, 2, 1.5], [0, -1, 0], 8)[0];
      expect(hit(1.5)?.distance).toBeCloseTo(2, 2);
      expect(realm.spherecast([1.5, 2, 1.5], [0, -1, 0], 0.1, 8).length).toBeGreaterThan(0);
      world.removeSolid([3, -1, 1], 255);
      world.removeSolid([4, -1, 1], 255);
      const originalFlush = realm.flush.bind(realm);
      let flushes = 0;
      realm.flush = () => {
        originalFlush();
        if (++flushes === 2) throw new Error('injected failure after commit');
      };
      expect(() => adapter.sync()).toThrow('injected failure');
      expect(adapter.pendingCount).toBe(2);
      expect(adapter.getRegion([0, -1, 0])?.publishedRevision).toBeNull();
      realm.flush = originalFlush;
      adapter.sync();
      expect(adapter.pendingCount).toBe(0);
      expect(adapter.getRegion([0, -1, 0])?.publishedRevision).toBe(world.revision);
      expect(hit(3.5)!.distance).toBeGreaterThan(2.05);
      expect(hit(4.5)!.distance).toBeGreaterThan(2.05);
      adapter.setOrigin([100, 0, 0]);
      adapter.sync();
      expect(hit(-98.5)?.distance).toBeCloseTo(2, 2);
      expect(hit(1.5)).toBeUndefined();
      realm.flush = () => {
        throw new Error('injected removal failure');
      };
      expect(() => adapter.removeRegion([0, -1, 0])).toThrow('injected removal failure');
      expect(adapter.getRegion([0, -1, 0])?.removing).toBe(true);
      realm.flush = originalFlush;
      adapter.sync();
      expect(hit(-98.5)).toBeUndefined();
      adapter.addRegion([0, 0, 0]);
      adapter.sync();
      expect(hit(-98.5)).toBeUndefined();
      adapter.dispose();
      expect([...realm.getGeometries()].length).toBe(0);
    } finally {
      adapter.dispose();
      world.dispose();
      realm.dispose();
      transport.dispose();
    }
  });

  test('uses a local origin for coordinates at ten million units', () => {
    const transport = createBunTransport({ headless: true });
    const realm = new Realm3D(983);
    realm.bindEngine(transport.engine);
    const materials = new MaterialRegistry([
      {
        id: 1,
        name: 'soil',
        density: 1,
        hardness: 1,
        porosity: 0.5,
        permeability: 0.5,
        compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
      }
    ]);
    const world = new VoxelWorld({
      materials,
      generator: createFlatGenerator({ materialId: 1, height: 0, compactionDepth: 10 }),
      chunkSize: 4,
      maxChunks: 2
    });
    const materialId = realm.createMaterial({ baseColor: [1, 1, 1, 1] }).materialId;
    const adapter = new PlanetRealmAdapter(world, realm, materialId, undefined, [10_000_000, 0, 0]);
    try {
      adapter.addRegion([2_500_000, -1, 0]);
      adapter.sync();
      expect(realm.raycast([1.5, 2, 1.5], [0, -1, 0], 5)[0]?.distance).toBeCloseTo(2, 2);
      world.removeSolid([10_000_001, -1, 1], 255);
      adapter.sync();
      expect(realm.raycast([1.5, 2, 1.5], [0, -1, 0], 5)[0]!.distance).toBeGreaterThan(2.05);
    } finally {
      adapter.dispose();
      world.dispose();
      realm.dispose();
      transport.dispose();
    }
  });

  test('bounds publication work and releases unedited chunk pins with the region', () => {
    const transport = createBunTransport({ headless: true });
    const realm = new Realm3D(985);
    realm.bindEngine(transport.engine);
    const materials = new MaterialRegistry([
      {
        id: 1,
        name: 'soil',
        density: 1,
        hardness: 1,
        porosity: 0.5,
        permeability: 0.5,
        compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
      }
    ]);
    const world = new VoxelWorld({
      materials,
      generator: createFlatGenerator({ materialId: 1, height: 0, compactionDepth: 10 }),
      chunkSize: 4,
      maxChunks: 2
    });
    const adapter = new PlanetRealmAdapter(
      world,
      realm,
      realm.createMaterial({ baseColor: [1, 1, 1, 1] }).materialId
    );
    const scheduler = new PlanetScheduler(world, { maxPending: 1 });
    try {
      adapter.addRegion([0, -1, 0]);
      adapter.addRegion([1, -1, 0]);
      scheduler.setMode([0, -1, 0], 'active');
      expect(world.releaseChunk([0, -1, 0])).toBe(false);
      expect(adapter.sync(0)).toBe(0);
      expect(adapter.pendingCount).toBe(2);
      expect(adapter.sync(1)).toBe(1);
      expect(adapter.pendingCount).toBe(1);
      expect(adapter.sync(1)).toBe(1);
      expect(adapter.pendingCount).toBe(0);
      expect(() => adapter.sync(-1)).toThrow();
      adapter.removeRegion([0, -1, 0]);
      expect(world.releaseChunk([0, -1, 0])).toBe(false);
      scheduler.unregister([0, -1, 0]);
      expect(world.releaseChunk([0, -1, 0])).toBe(true);
      adapter.dispose();
      expect(world.releaseChunk([1, -1, 0])).toBe(true);
      expect([...realm.getGeometries()].length).toBe(0);
    } finally {
      scheduler.dispose();
      adapter.dispose();
      world.dispose();
      realm.dispose();
      transport.dispose();
    }
  });
  test('filtered terrain republishes when edits reach beyond the default dirty halo', () => {
    const transport = createBunTransport({ headless: true });
    const realm = new Realm3D(989);
    realm.bindEngine(transport.engine);
    const materials = new MaterialRegistry([
      {
        id: 1,
        name: 'rock',
        density: 1,
        hardness: 1,
        porosity: 0,
        permeability: 0,
        compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
      }
    ]);
    const world = new VoxelWorld({
      materials,
      generator: createFlatGenerator({ materialId: 1, height: -10, compactionDepth: 1 }),
      chunkSize: 4,
      maxChunks: 2
    });
    const adapter = new PlanetRealmAdapter(
      world,
      realm,
      realm.createMaterial({}).materialId,
      undefined,
      undefined,
      undefined,
      { smoothing: 1, connectivity: 1 }
    );
    try {
      adapter.addRegion([0, 0, 0]);
      adapter.addRegion([1, 0, 0]);
      adapter.sync();
      world.addSolid([6, 1, 1], 1, 255);
      expect(adapter.sync()).toBe(2);
      expect(adapter.getRegion([0, 0, 0])!.publishedRevision).toBe(world.revision);
    } finally {
      adapter.dispose();
      world.dispose();
      realm.dispose();
      transport.dispose();
    }
  });
});

import { describe, expect, test } from 'bun:test';
import { Realm3D } from '@galfus/engine';
import { createBunTransport } from '@galfus/transport-bun';
import {
  createFlatGenerator,
  LiquidRealmAdapter,
  LiquidSimulation,
  MaterialRegistry,
  PlanetRealmAdapter,
  PlanetScheduler,
  SedimentSimulation,
  VoxelWorld
} from '../src';

const native = process.env.GALFUS_TEST_NATIVE_PHYSICS === '1' ? describe : describe.skip;
native('liquid Realm3D adapter', () => {
  test('bounds publication, reports overdue work, recovers failures and releases resources', () => {
    const transport = createBunTransport({ headless: true });
    const realm = new Realm3D(986);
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
      generator: createFlatGenerator({ materialId: 1, height: -10, compactionDepth: 4 }),
      chunkSize: 2,
      maxChunks: 4
    });
    const liquid = new LiquidSimulation(world, {
      stepSeconds: 0.05,
      gravity: { type: 'constant', vector: [0, -1, 0] }
    });
    const adapter = new LiquidRealmAdapter(liquid, realm, {
      minIntervalSeconds: 1,
      maxLagSeconds: 0.5
    });
    try {
      adapter.addRegion([0, 0, 0]);
      adapter.addRegion([1, 0, 0]);
      liquid.addLiquid([1, 0, 0], 0.5);
      liquid.addLiquid([2, 0, 0], 0.5);
      expect(adapter.sync(0, 0)).toBe(0);
      expect(adapter.stats().pendingRegions).toBe(2);
      expect(adapter.sync(0, 1)).toBe(1);
      expect(adapter.sync(0, 1)).toBe(1);
      expect(adapter.stats().lastUploadBytes).toBeGreaterThan(0);
      const id = adapter.getRegion([0, 0, 0])!.geometryId;
      liquid.addLiquid([1, 0, 0], 0.1);
      expect(adapter.sync(0.1)).toBe(0);
      expect(adapter.stats(0.7).overdue).toBe(true);
      expect(adapter.sync(0.7, 1)).toBe(1);
      expect(adapter.getRegion([0, 0, 0])!.geometryId).toBe(id);
      expect(adapter.stats().pendingRegions).toBe(1);
      const original = realm.flush.bind(realm);
      realm.flush = () => {
        original();
        throw new Error('injected');
      };
      expect(() => adapter.sync(0.7, 1)).toThrow('injected');
      expect(adapter.stats().pendingRegions).toBe(2);
      realm.flush = original;
      adapter.sync(2);
      expect(adapter.stats().pendingRegions).toBe(0);
      expect(world.releaseChunk([0, 0, 0])).toBe(false);
      realm.flush = () => {
        throw new Error('removal failed');
      };
      expect(() => adapter.removeRegion([1, 0, 0])).toThrow('removal failed');
      expect(adapter.getRegion([1, 0, 0])?.removing).toBe(true);
      expect(world.releaseChunk([1, 0, 0])).toBe(false);
      realm.flush = original;
      adapter.sync(3);
      liquid.removeLiquid([2, 0, 0], 0.5);
      expect(liquid.releaseEmptyChunk([1, 0, 0])).toBe(true);
      expect(world.releaseChunk([1, 0, 0])).toBe(true);
      adapter.dispose();
      expect([...realm.getGeometries()]).toHaveLength(0);
      expect([...realm.getMaterials()]).toHaveLength(0);
    } finally {
      adapter.dispose();
      liquid.dispose({ discard: true });
      world.dispose();
      realm.dispose();
      transport.dispose();
    }
  });
  test('publishes sources, boundary changes, solid edits and drained surfaces dynamically', () => {
    const transport = createBunTransport({ headless: true });
    const realm = new Realm3D(987);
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
      maxChunks: 3
    });
    const liquid = new LiquidSimulation(world, {
      stepSeconds: 0.1,
      gravity: { type: 'constant', vector: [1, 0, 0] }
    });
    const adapter = new LiquidRealmAdapter(liquid, realm, { smoothing: 1 });
    try {
      for (const x of [0, 1, 8]) adapter.addRegion([x, 0, 0]);
      expect(adapter.sync(0)).toBe(0);
      expect(adapter.stats().pendingRegions).toBe(0);
      expect(adapter.getRegion([8, 0, 0])!.geometryId).toBeUndefined();
      liquid.addLiquid([3, 1, 1], 0.8);
      expect(adapter.sync(1)).toBe(2);
      expect(adapter.getRegion([0, 0, 0])!.geometryId).toBeDefined();
      expect(adapter.getRegion([1, 0, 0])!.geometryId).toBeDefined();
      const distantRevision = adapter.getRegion([8, 0, 0])!.publishedRevision;
      const updated = new Map<number, number>();
      const update = realm.updateGeometry.bind(realm);
      realm.updateGeometry = (...args: Parameters<typeof realm.updateGeometry>) => {
        updated.set(args[0], args[1].indices?.length ?? 0);
        return update(...args);
      };
      world.addSolid([4, 2, 1], 1, 255);
      expect(adapter.sync(2)).toBe(2);
      expect(adapter.getRegion([8, 0, 0])!.publishedRevision).toBe(distantRevision);
      expect(updated.size).toBe(2);
      updated.clear();
      liquid.removeLiquid([3, 1, 1], 0.8);
      expect(adapter.sync(3)).toBe(2);
      expect([...updated.values()]).toEqual([0, 0]);
      expect(adapter.stats().pendingRegions).toBe(0);
      world.markStateChanged();
      expect(adapter.sync(4)).toBe(0);
      expect(adapter.stats().pendingRegions).toBe(0);
      const custom = new LiquidRealmAdapter(
        { world, maxFlow: liquid.maxFlow, getCell: liquid.getCell.bind(liquid) },
        realm
      );
      try {
        custom.addRegion([0, 0, 0]);
        expect(custom.sync(4)).toBe(1);
        world.markStateChanged();
        expect(custom.sync(5)).toBe(1);
      } finally {
        custom.dispose();
      }
    } finally {
      adapter.dispose();
      liquid.dispose({ discard: true });
      world.dispose();
      realm.dispose();
      transport.dispose();
    }
  });

  test('publishes terrain after granular simulation and liquid after a subsequent flow step', () => {
    const transport = createBunTransport({ headless: true });
    const realm = new Realm3D(988);
    realm.bindEngine(transport.engine);
    const materials = new MaterialRegistry([
      {
        id: 1,
        name: 'sand',
        density: 1,
        hardness: 1,
        porosity: 0,
        permeability: 0,
        granular: { rate: 2550 },
        compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
      }
    ]);
    const world = new VoxelWorld({
      materials,
      generator: createFlatGenerator({ materialId: 1, height: -10, compactionDepth: 1 }),
      chunkSize: 4,
      maxChunks: 2
    });
    const liquid = new LiquidSimulation(world, {
      stepSeconds: 0.1,
      mobility: 10,
      gravity: { type: 'constant', vector: [1, 0, 0] }
    });
    const sediment = new SedimentSimulation(liquid);
    const scheduler = new PlanetScheduler(world, { maxPending: 1 });
    const terrain = new PlanetRealmAdapter(world, realm, realm.createMaterial({}).materialId);
    const water = new LiquidRealmAdapter(liquid, realm);
    const regions = [
      [0, 0, 0],
      [1, 0, 0]
    ] as const;
    try {
      for (const coord of regions) {
        scheduler.setMode(coord, 'active');
        terrain.addRegion(coord);
        water.addRegion(coord);
      }
      terrain.sync();
      water.sync(0);
      world.addSolid([3, 1, 1], 1, 255);
      liquid.addLiquid([3, 2, 1], 0.8);
      scheduler.advanceTick();
      scheduler.enqueue(regions);
      expect(sediment.step(scheduler, scheduler.claim()!)).toBe(true);
      expect(world.getCell([4, 1, 1]).occupancy).toBe(255);
      expect(terrain.sync()).toBe(2);
      expect(terrain.getRegion([1, 0, 0])!.publishedRevision).toBe(world.revision);
      expect(water.sync(1)).toBeGreaterThan(0);
      scheduler.advanceTick();
      scheduler.enqueue(regions);
      expect(liquid.step(scheduler, scheduler.claim()!)).toBe(true);
      expect(liquid.getCell([4, 2, 1]).amount).toBeGreaterThan(0);
      expect(water.sync(2)).toBeGreaterThan(0);
      expect(water.getRegion([1, 0, 0])!.publishedRevision).toBe(world.revision);
    } finally {
      water.dispose();
      terrain.dispose();
      scheduler.dispose();
      sediment.dispose({ discard: true });
      liquid.dispose({ discard: true });
      world.dispose();
      realm.dispose();
      transport.dispose();
    }
  });
});

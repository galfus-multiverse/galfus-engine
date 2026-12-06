import { describe, expect, test } from 'bun:test';
import { Realm3D } from '@galfus/engine';
import { createBunTransport } from '@galfus/transport-bun';
import {
  createFlatGenerator,
  LiquidRealmAdapter,
  LiquidSimulation,
  MaterialRegistry,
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
});

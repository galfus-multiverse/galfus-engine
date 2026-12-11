import { describe, expect, test } from 'bun:test';
import {
  createFlatGenerator,
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  SedimentSimulation,
  SoluteSimulation,
  VoxelWorld
} from '../src';
import type { VoxelCoord } from '../src';

function setup(maxCellsPerStep = 8) {
  const materials = new MaterialRegistry([
    {
      id: 1,
      name: 'inert',
      density: 1,
      hardness: 1,
      porosity: 0,
      permeability: 0,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    }
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 1 }),
    chunkSize: 2,
    maxChunks: 2
  });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.1,
    gravity: { type: 'constant', vector: [0, -1, 0] }
  });
  const sediment = new SedimentSimulation(liquid, { maxCellsPerStep });
  const solute = new SoluteSimulation(liquid, {
    maxCellsPerStep,
    rules: [{ materialId: 1, solubility: 1, dissolveRate: 0, precipitateRate: 0 }]
  });
  const scheduler = new PlanetScheduler(world, { maxPending: 2 });
  const region: VoxelCoord = [0, 0, 0],
    p: VoxelCoord = [0, 0, 0];
  scheduler.setMode(region, 'active');
  liquid.addLiquid(p, 0.5);
  sediment.add(p, 1, 0.1);
  solute.add(p, 1, 0.1);
  return { world, scheduler, liquid, sediment, solute, region, p };
}

describe('inactive reaction fast path', () => {
  test('preserves inventories and normal scheduler revision semantics', () => {
    const { world, scheduler, liquid, sediment, solute, region, p } = setup();
    for (const simulation of [sediment, solute]) {
      scheduler.advanceTick();
      scheduler.enqueue([region]);
      const revision = world.revision;
      expect(simulation.step(scheduler, scheduler.claim()!)).toBe(true);
      expect(world.revision).toBe(revision + 1);
    }
    expect(liquid.getCell(p).amount).toBe(0.5);
    expect(sediment.getMass(p, 1)).toBe(0.1);
    expect(solute.getMass(p, 1)).toBe(0.1);
    expect(scheduler.pendingCount).toBe(0);
  });
  test('stale leases are retried and step limits still apply', () => {
    const { world, scheduler, sediment, solute, region } = setup(1);
    scheduler.enqueue([region]);
    const stale = scheduler.claim()!;
    world.markStateChanged();
    expect(sediment.step(scheduler, stale)).toBe(false);
    expect(scheduler.pendingCount).toBe(1);
    expect(() => sediment.step(scheduler, scheduler.claim()!)).toThrow('cell limit');
    expect(scheduler.pendingCount).toBe(1);
    scheduler.cancel(stale.jobId);
    scheduler.enqueue([region]);
    expect(() => solute.step(scheduler, scheduler.claim()!)).toThrow('cell limit');
    expect(scheduler.pendingCount).toBe(1);
  });
});

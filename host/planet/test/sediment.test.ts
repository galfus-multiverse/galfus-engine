import { describe, expect, test } from 'bun:test';
import {
  createFlatGenerator,
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  SedimentSimulation,
  VoxelWorld
} from '../src';
import type { LiquidGravity, MaterialDefinition, VoxelCoord } from '../src';

function setup(
  gravity: LiquidGravity = { type: 'constant', vector: [1, 0, 0] },
  maxMaterialsPerChunk = 8
) {
  const soil: MaterialDefinition = {
    id: 1,
    name: 'soil',
    density: 1,
    hardness: 1,
    porosity: 0.5,
    permeability: 0,
    compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 },
    erosion: { threshold: 0.01, rate: 2550, settlingRate: 255 }
  };
  const sand: MaterialDefinition = {
    ...soil,
    id: 2,
    name: 'sand',
    erosion: { threshold: 0.01, rate: 0, settlingRate: 255 },
    granular: { rate: 100 }
  };
  const materials = new MaterialRegistry([soil, sand]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 4 }),
    chunkSize: 1,
    maxChunks: 8
  });
  const scheduler = new PlanetScheduler(world, { maxPending: 4 });
  const liquid = new LiquidSimulation(world, { stepSeconds: 0.1, mobility: 10, gravity });
  const sediment = new SedimentSimulation(liquid, { maxMaterialsPerChunk });
  return { world, scheduler, liquid, sediment };
}
function step(
  scheduler: PlanetScheduler,
  what: LiquidSimulation | SedimentSimulation,
  regions: VoxelCoord[]
) {
  scheduler.advanceTick();
  scheduler.enqueue(regions);
  const lease = scheduler.claim();
  if (!lease || !what.step(scheduler, lease)) throw new Error('Expected committed step');
}
function close(
  world: VoxelWorld,
  scheduler: PlanetScheduler,
  liquid: LiquidSimulation,
  sediment: SedimentSimulation
) {
  sediment.dispose({ discard: true });
  liquid.dispose({ discard: true });
  scheduler.dispose();
  world.dispose();
}

describe('sediment transport and terrain interaction', () => {
  test('suspended material follows accepted liquid transfers across chunk boundaries', () => {
    const { world, scheduler, liquid, sediment } = setup();
    const a: VoxelCoord = [0, 0, 0],
      b: VoxelCoord = [1, 0, 0];
    scheduler.setMode(a, 'active');
    scheduler.setMode(b, 'active');
    liquid.addLiquid(a, 1);
    sediment.add(a, 1, 0.3);
    step(scheduler, liquid, [a, b]);
    expect(sediment.getMass(b, 1)).toBeGreaterThan(0);
    expect(sediment.getMass(a, 1) + sediment.getMass(b, 1)).toBeCloseTo(0.3, 12);
    expect(liquid.getCell(b).amount).toBeGreaterThan(0);
    close(world, scheduler, liquid, sediment);
  });
  test('overfull destination rejects the whole liquid and sediment step without loss', () => {
    const { world, scheduler, liquid, sediment } = setup(
      { type: 'constant', vector: [1, 0, 0] },
      1
    );
    const a: VoxelCoord = [0, 0, 0],
      b: VoxelCoord = [1, 0, 0];
    scheduler.setMode(a, 'active');
    scheduler.setMode(b, 'active');
    liquid.addLiquid(a, 0.8);
    liquid.addLiquid(b, 0.2);
    sediment.add(a, 1, 0.3);
    sediment.add(b, 2, 0.1);
    scheduler.enqueue([a, b]);
    expect(() => liquid.step(scheduler, scheduler.claim()!)).toThrow('material limit');
    expect(liquid.getCell(a).amount).toBe(0.8);
    expect(liquid.getCell(b).amount).toBe(0.2);
    expect(sediment.getMass(a, 1)).toBe(0.3);
    expect(sediment.getMass(b, 2)).toBe(0.1);
    expect(scheduler.pendingCount).toBe(1);
    close(world, scheduler, liquid, sediment);
  });
  test('erosion requires flow and transfers the exact solid mass to suspended sediment', () => {
    const { world, scheduler, liquid, sediment } = setup();
    const soil: VoxelCoord = [0, 0, 0],
      water: VoxelCoord = [1, 0, 0],
      end: VoxelCoord = [2, 0, 0];
    const regions = [soil, water, end];
    regions.forEach((p) => scheduler.setMode(p, 'active'));
    world.addSolid(soil, 1, 255);
    liquid.addLiquid(water, 0.8);
    liquid.addLiquid(end, 0.2);
    step(scheduler, sediment, regions);
    expect(world.getCell(soil).occupancy).toBe(255);
    step(scheduler, liquid, regions);
    step(scheduler, sediment, regions);
    const remaining = world.getCell(soil).occupancy;
    expect(remaining).toBeLessThan(255);
    expect((sediment.totals().get(1) ?? 0) + remaining / 255).toBeCloseTo(1, 12);
    close(world, scheduler, liquid, sediment);
  });
  test('settles into compatible open space without overwriting another material', () => {
    for (const incompatible of [false, true]) {
      const { world, scheduler, liquid, sediment } = setup({
        type: 'constant',
        vector: [0, -1, 0]
      });
      const top: VoxelCoord = [0, 1, 0],
        bottom: VoxelCoord = [0, 0, 0];
      const regions = [top, bottom];
      regions.forEach((p) => scheduler.setMode(p, 'active'));
      if (incompatible) world.addSolid(bottom, 2, 30);
      liquid.addLiquid(top, 0.5);
      sediment.add(top, 1, 0.1);
      step(scheduler, sediment, regions);
      const cell = world.getCell(bottom),
        remaining = sediment.getMass(top, 1);
      if (incompatible) {
        expect(cell.materialId).toBe(2);
        expect(cell.occupancy).toBe(30);
        expect(remaining).toBe(0.1);
      } else {
        expect(cell.materialId).toBe(1);
        expect(cell.occupancy).toBeGreaterThan(0);
        expect(remaining + cell.occupancy / 255).toBeCloseTo(0.1, 12);
      }
      close(world, scheduler, liquid, sediment);
    }
  });
  test('granular material moves along planar and radial gravity while conserving solid mass', () => {
    for (const radial of [false, true]) {
      const { world, scheduler, liquid, sediment } = setup(
        radial
          ? { type: 'radial', center: [0.5, 0.5, 0.5], strength: 1 }
          : { type: 'constant', vector: [0, -1, 0] }
      );
      const source: VoxelCoord = radial ? [2, 0, 0] : [0, 1, 0],
        target: VoxelCoord = radial ? [1, 0, 0] : [0, 0, 0];
      scheduler.setMode(source, 'active');
      scheduler.setMode(target, 'active');
      world.addSolid(source, 2, 100);
      step(scheduler, sediment, [source, target]);
      expect(world.getCell(source).occupancy).toBe(90);
      expect(world.getCell(target).occupancy).toBe(10);
      expect(world.getCell(source).occupancy + world.getCell(target).occupancy).toBe(100);
      close(world, scheduler, liquid, sediment);
    }
  });
  test('fully saturated impermeable material cannot erode or release its pore liquid', () => {
    const { world, scheduler, liquid, sediment } = setup();
    const soil: VoxelCoord = [0, 0, 0],
      water: VoxelCoord = [1, 0, 0],
      end: VoxelCoord = [2, 0, 0];
    const regions = [soil, water, end];
    regions.forEach((p) => scheduler.setMode(p, 'active'));
    world.addSolid(soil, 1, 255);
    liquid.addPoreLiquid(soil, 0.5);
    liquid.addLiquid(water, 0.8);
    liquid.addLiquid(end, 0.2);
    step(scheduler, liquid, regions);
    step(scheduler, sediment, regions);
    expect(world.getCell(soil).occupancy).toBe(255);
    expect(liquid.getPoreCell(soil).amount).toBe(0.5);
    expect(sediment.totals().get(1) ?? 0).toBe(0);
    close(world, scheduler, liquid, sediment);
  });
  test('repeated erosion and transport conserve solid plus suspended mass', () => {
    const { world, scheduler, liquid, sediment } = setup();
    const regions: VoxelCoord[] = [
      [0, 0, 0],
      [1, 0, 0],
      [2, 0, 0],
      [3, 0, 0]
    ];
    regions.forEach((p) => scheduler.setMode(p, 'active'));
    world.addSolid(regions[0]!, 1, 255);
    liquid.addLiquid(regions[1]!, 0.8);
    liquid.addLiquid(regions[2]!, 0.2);
    sediment.add(regions[1]!, 1, 0.05);
    for (let i = 0; i < 10000; i++) {
      step(scheduler, liquid, regions);
      step(scheduler, sediment, regions);
    }
    const solid = regions.reduce((sum, p) => {
      const c = world.getCell(p);
      return sum + (c.materialId === 1 ? c.occupancy / 255 : 0);
    }, 0);
    expect(solid + (sediment.totals().get(1) ?? 0)).toBeCloseTo(1.05, 10);
    expect(liquid.stats().totalLiquid).toBeCloseTo(1, 10);
    close(world, scheduler, liquid, sediment);
  });
  test('sediment stays accounted for when liquid is explicitly drained', () => {
    const { world, scheduler, liquid, sediment } = setup();
    const p: VoxelCoord = [0, 0, 0];
    scheduler.setMode(p, 'active');
    liquid.addLiquid(p, 0.2);
    sediment.add(p, 1, 0.03);
    liquid.removeLiquid(p, 0.2);
    expect(sediment.getMass(p, 1)).toBe(0.03);
    expect(() => liquid.dispose()).toThrow('sediment transport');
    expect(() => sediment.dispose()).toThrow('Sediment remains');
    sediment.remove(p, 1, 0.03);
    sediment.dispose();
    liquid.dispose();
    scheduler.dispose();
    world.dispose();
  });
  test('distinct materials retain their identities while moving together', () => {
    const { world, scheduler, liquid, sediment } = setup();
    const a: VoxelCoord = [0, 0, 0],
      b: VoxelCoord = [1, 0, 0];
    scheduler.setMode(a, 'active');
    scheduler.setMode(b, 'active');
    liquid.addLiquid(a, 1);
    sediment.add(a, 1, 0.3);
    sediment.add(a, 2, 0.2);
    step(scheduler, liquid, [a, b]);
    expect(sediment.getMass(b, 1)).toBeGreaterThan(0);
    expect(sediment.getMass(b, 2)).toBeGreaterThan(0);
    expect(sediment.getMass(a, 1) + sediment.getMass(b, 1)).toBeCloseTo(0.3, 12);
    expect(sediment.getMass(a, 2) + sediment.getMass(b, 2)).toBeCloseTo(0.2, 12);
    close(world, scheduler, liquid, sediment);
  });
  test('solid batches fail before committing if any change violates liquid capacity', () => {
    const { world, scheduler, liquid, sediment } = setup();
    const a: VoxelCoord = [0, 0, 0],
      b: VoxelCoord = [1, 0, 0];
    scheduler.setMode(a, 'active');
    scheduler.setMode(b, 'active');
    liquid.addLiquid(b, 1);
    expect(() =>
      world.prepareSolidBatch([
        { position: a, cell: { materialId: 1, occupancy: 1, compaction: 0 } },
        { position: b, cell: { materialId: 1, occupancy: 1, compaction: 0 } }
      ])
    ).toThrow('liquid capacity');
    expect(world.getCell(a).occupancy).toBe(0);
    expect(world.getCell(b).occupancy).toBe(0);
    close(world, scheduler, liquid, sediment);
  });
  test('deposition into wet space is limited by free liquid capacity', () => {
    const { world, scheduler, liquid, sediment } = setup({ type: 'constant', vector: [0, -1, 0] });
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0];
    scheduler.setMode(top, 'active');
    scheduler.setMode(bottom, 'active');
    liquid.addLiquid(top, 0.5);
    liquid.addLiquid(bottom, 0.98);
    sediment.add(top, 1, 0.2);
    step(scheduler, sediment, [top, bottom]);
    const cell = world.getCell(bottom),
      remaining = sediment.getMass(top, 1);
    expect(cell.occupancy).toBeGreaterThan(0);
    expect(liquid.getCell(bottom).amount).toBeLessThanOrEqual(1 - cell.occupancy / 255);
    expect(remaining + cell.occupancy / 255).toBeCloseTo(0.2, 12);
    expect(liquid.stats().totalLiquid).toBeCloseTo(1.48, 12);
    close(world, scheduler, liquid, sediment);
  });
  test('a debt limit failure rolls back every staged erosion in the group', () => {
    const { world, scheduler, liquid, sediment: old } = setup();
    old.dispose();
    const sediment = new SedimentSimulation(liquid, { maxDebtEntries: 1 });
    const regions: VoxelCoord[] = [
      [0, 0, 0],
      [1, 0, 0],
      [2, 0, 0],
      [0, 0, 1],
      [1, 0, 1],
      [2, 0, 1]
    ];
    regions.forEach((p) => scheduler.setMode(p, 'active'));
    for (const z of [0, 1]) {
      world.addSolid([0, 0, z], 1, 255);
      liquid.addLiquid([1, 0, z], 0.8);
      liquid.addLiquid([2, 0, z], 0.2);
    }
    step(scheduler, liquid, regions);
    scheduler.advanceTick();
    scheduler.enqueue(regions);
    expect(() => sediment.step(scheduler, scheduler.claim()!)).toThrow('debt limit');
    expect(world.getCell([0, 0, 0]).occupancy).toBe(255);
    expect(world.getCell([0, 0, 1]).occupancy).toBe(255);
    expect(sediment.totals().size).toBe(0);
    expect(scheduler.pendingCount).toBe(1);
    close(world, scheduler, liquid, sediment);
  });

  test('prepared solid batches reject stale revisions and released chunks', () => {
    const { world, scheduler, liquid, sediment } = setup();
    const a: VoxelCoord = [0, 0, 0],
      b: VoxelCoord = [1, 0, 0];
    world.getChunk(a);
    world.getChunk(b);
    const stale = world.prepareSolidBatch([
      { position: a, cell: { materialId: 1, occupancy: 1, compaction: 0 } }
    ]);
    world.addSolid(b, 1, 1);
    expect(stale).toThrow('Stale solid batch');
    expect(world.getCell(a).occupancy).toBe(0);
    const released = world.prepareSolidBatch([
      { position: a, cell: { materialId: 1, occupancy: 1, compaction: 0 } }
    ]);
    expect(world.releaseChunk(a)).toBe(true);
    expect(released).toThrow('Stale solid batch');
    expect(world.getCell(a).occupancy).toBe(0);
    close(world, scheduler, liquid, sediment);
  });
});

import { describe, expect, test } from 'bun:test';
import {
  createFlatGenerator,
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  VoxelWorld
} from '../src';
import type { VoxelCoord } from '../src';

function setup(permeability = 1, viscosity = 1) {
  const materials = new MaterialRegistry([
    {
      id: 1,
      name: 'sand',
      density: 1,
      hardness: 1,
      porosity: 0.5,
      permeability,
      compaction: { density: 1.2, hardness: 1.5, porosity: 0.2, permeability: 0.1 }
    }
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 4 }),
    chunkSize: 1,
    maxChunks: 8
  });
  const scheduler = new PlanetScheduler(world, { maxPending: 4 });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.05,
    mobility: 1,
    viscosity,
    gravity: { type: 'constant', vector: [0, -1, 0] }
  });
  return { world, scheduler, liquid };
}
function step(scheduler: PlanetScheduler, liquid: LiquidSimulation, coords: VoxelCoord[]) {
  scheduler.advanceTick();
  scheduler.enqueue(coords);
  const lease = scheduler.claim();
  if (!lease || !liquid.step(scheduler, lease)) throw new Error('Expected successful step');
}
function close(world: VoxelWorld, scheduler: PlanetScheduler, liquid: LiquidSimulation) {
  liquid.dispose({ discard: true });
  scheduler.dispose();
  world.dispose();
}

describe('porous liquid', () => {
  test('infiltrates a full solid across chunks and preserves mass over 10,000 steps', () => {
    const { world, scheduler, liquid } = setup();
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0];
    scheduler.setMode(top, 'active');
    scheduler.setMode(bottom, 'active');
    world.addSolid(bottom, 1, 255);
    liquid.addLiquid(top, 1);
    step(scheduler, liquid, [top, bottom]);
    expect(liquid.getPoreCell(bottom).amount).toBeGreaterThan(0);
    expect(liquid.getCell(bottom).amount).toBe(0);
    for (let i = 1; i < 10000; i++) step(scheduler, liquid, [top, bottom]);
    const pore = liquid.getPoreCell(bottom),
      stats = liquid.stats();
    expect(pore.capacity).toBe(0.5);
    expect(pore.saturation).toBeLessThanOrEqual(1);
    expect(pore.saturation).toBeGreaterThan(0.99);
    expect(Math.abs(stats.totalLiquid - 1)).toBeLessThanOrEqual(1e-6 + 1e-5);
    expect(stats.poreLiquid).toBeGreaterThan(0);
    expect(stats.freeLiquid + stats.poreLiquid).toBe(stats.totalLiquid);
    close(world, scheduler, liquid);
  });
  test('impermeability blocks infiltration and viscosity scales it', () => {
    const amounts: number[] = [];
    for (const [permeability, viscosity] of [
      [0, 1],
      [1, 1],
      [1, 5]
    ] as const) {
      const { world, scheduler, liquid } = setup(permeability, viscosity);
      const top: VoxelCoord = [0, 1, 0],
        bottom: VoxelCoord = [0, 0, 0];
      scheduler.setMode(top, 'active');
      scheduler.setMode(bottom, 'active');
      world.addSolid(bottom, 1, 255);
      liquid.addLiquid(top, 1);
      step(scheduler, liquid, [top, bottom]);
      amounts.push(liquid.getPoreCell(bottom).amount);
      close(world, scheduler, liquid);
    }
    expect(amounts[0]).toBe(0);
    expect(amounts[1]!).toBeGreaterThan(amounts[2]!);
    expect(amounts[2]!).toBeGreaterThan(0);
  });
  test('same-cell free water exchanges with pores without exceeding either capacity', () => {
    const { world, scheduler, liquid } = setup();
    const p: VoxelCoord = [0, 0, 0];
    scheduler.setMode(p, 'active');
    world.addSolid(p, 1, 128);
    liquid.addLiquid(p, 0.49);
    step(scheduler, liquid, [p]);
    const pore = liquid.getPoreCell(p),
      free = liquid.getCell(p).amount;
    expect(pore.amount).toBeGreaterThan(0);
    expect(pore.amount).toBeLessThanOrEqual(pore.capacity);
    expect(free).toBeLessThanOrEqual(1 - 128 / 255);
    expect(free + pore.amount).toBeCloseTo(0.49, 12);
    close(world, scheduler, liquid);
  });
  test('compaction changes capacity and permeability, and pore-to-pore flow crosses chunks', () => {
    const { world, scheduler, liquid } = setup();
    const a: VoxelCoord = [0, 0, 0],
      b: VoxelCoord = [1, 0, 0];
    scheduler.setMode(a, 'active');
    scheduler.setMode(b, 'active');
    world.addSolid(a, 1, 255, 0);
    world.addSolid(b, 1, 255, 255);
    expect(liquid.getPoreCell(b).capacity).toBeCloseTo(0.1);
    expect(liquid.getPoreCell(b).permeability).toBeCloseTo(0.1);
    liquid.addPoreLiquid(a, 0.5);
    step(scheduler, liquid, [a, b]);
    expect(liquid.getPoreCell(b).amount).toBeGreaterThan(0);
    expect(liquid.stats().totalLiquid).toBeCloseTo(0.5, 12);
    close(world, scheduler, liquid);
  });
  test('dirty queue cannot remove capacity guard; excavation and compaction reject pore loss', () => {
    const { world, scheduler, liquid } = setup();
    const p: VoxelCoord = [0, 0, 0];
    scheduler.setMode(p, 'active');
    world.addSolid(p, 1, 255);
    liquid.addPoreLiquid(p, 0.4);
    world.takeDirtyChunks();
    expect(
      () =>
        new LiquidSimulation(world, {
          stepSeconds: 1,
          gravity: { type: 'constant', vector: [0, -1, 0] }
        })
    ).toThrow('already attached');
    expect(() => world.removeSolid(p, 100)).toThrow('pore capacity');
    expect(() => world.setCell(p, { materialId: 1, occupancy: 255, compaction: 255 })).toThrow(
      'pore capacity'
    );
    expect(liquid.getPoreCell(p).amount).toBe(0.4);
    expect(liquid.releaseEmptyChunk(p)).toBe(false);
    expect(() => liquid.dispose()).toThrow('Liquid remains');
    liquid.removePoreLiquid(p, 0.4);
    expect(liquid.stats().sourceTotal).toBe(0.4);
    expect(liquid.stats().sinkTotal).toBe(0.4);
    world.removeSolid(p, 100);
    expect(liquid.releaseEmptyChunk(p)).toBe(true);
    liquid.dispose();
    scheduler.dispose();
    world.dispose();
  });
  test('paused boundary keeps inventories and queued exchange until resumed', () => {
    const { world, scheduler, liquid } = setup();
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0];
    scheduler.setMode(top, 'active');
    scheduler.setMode(bottom, 'paused');
    world.addSolid(bottom, 1, 255);
    liquid.addLiquid(top, 1);
    scheduler.enqueue([top, bottom]);
    expect(scheduler.claim()).toBeUndefined();
    expect(liquid.getPoreCell(bottom).amount).toBe(0);
    expect(liquid.stats(scheduler).pendingJobs).toBe(1);
    scheduler.setMode(bottom, 'active');
    expect(liquid.step(scheduler, scheduler.claim()!)).toBe(true);
    expect(liquid.getPoreCell(bottom).amount).toBeGreaterThan(0);
    expect(liquid.stats().totalLiquid).toBeCloseTo(1, 12);
    close(world, scheduler, liquid);
  });
  test('mixed porous/free compartments across eight chunks preserve all sources and sinks', () => {
    const { world, scheduler, liquid } = setup();
    const coords: VoxelCoord[] = [];
    for (let z = 0; z < 2; z++)
      for (let y = 0; y < 2; y++)
        for (let x = 0; x < 2; x++) {
          const p: VoxelCoord = [x, y, z];
          coords.push(p);
          scheduler.setMode(p, 'active');
          if ((x + y + z) % 2 === 0) {
            world.addSolid(p, 1, 128);
            liquid.addPoreLiquid(p, 0.1);
            liquid.addLiquid(p, 0.2);
          } else liquid.addLiquid(p, 0.4);
        }
    liquid.removePoreLiquid([0, 0, 0], 0.02);
    const initial = liquid.stats().totalLiquid;
    for (let i = 0; i < 1000; i++) step(scheduler, liquid, coords);
    const stats = liquid.stats();
    expect(Math.abs(stats.totalLiquid - initial)).toBeLessThanOrEqual(1e-6 + initial * 1e-5);
    expect(Math.abs(stats.totalLiquid - (stats.sourceTotal - stats.sinkTotal))).toBeLessThanOrEqual(
      1e-6 + initial * 1e-5
    );
    for (const p of coords) {
      const free = liquid.getCell(p).amount,
        pore = liquid.getPoreCell(p);
      expect(free).toBeGreaterThanOrEqual(0);
      expect(free).toBeLessThanOrEqual(1 - world.getCell(p).occupancy / 255);
      expect(pore.amount).toBeGreaterThanOrEqual(0);
      expect(pore.amount).toBeLessThanOrEqual(pore.capacity);
    }
    close(world, scheduler, liquid);
  });
  test('invalid porous calculation leaves both compartments unchanged and requeues work', () => {
    const { world, scheduler, liquid: old } = setup();
    old.dispose();
    const liquid = new LiquidSimulation(world, {
      stepSeconds: 0.05,
      gravity: { type: 'constant', vector: [0, -2, 0] },
      gravityScale: Number.MAX_VALUE
    });
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0];
    scheduler.setMode(top, 'active');
    scheduler.setMode(bottom, 'active');
    world.addSolid(bottom, 1, 255);
    liquid.addLiquid(top, 0.7);
    scheduler.enqueue([top, bottom]);
    expect(() => liquid.step(scheduler, scheduler.claim()!)).toThrow('Non-finite porous');
    expect(liquid.getCell(top).amount).toBe(0.7);
    expect(liquid.getPoreCell(bottom).amount).toBe(0);
    expect(liquid.stats(scheduler).pendingJobs).toBe(1);
    close(world, scheduler, liquid);
  });
});

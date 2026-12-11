import { expect, test } from 'bun:test';
import {
  createFlatGenerator,
  ImmiscibleSimulation,
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  SedimentSimulation,
  SoluteSimulation,
  VoxelWorld
} from '../src';
import type { VoxelCoord } from '../src';

function run(minTransfer: number) {
  const materials = new MaterialRegistry([
    {
      id: 1,
      name: 'soil',
      density: 1,
      hardness: 1,
      porosity: 0.5,
      permeability: 1,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    }
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 1 }),
    chunkSize: 1,
    maxChunks: 2
  });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.1,
    minTransfer,
    gravity: { type: 'constant', vector: [0, 0, 0] }
  });
  const phase = new ImmiscibleSimulation(liquid, {
    primaryDensity: 1,
    secondaryDensity: 0.5,
    secondaryViscosity: 1,
    separationRate: 1
  });
  const sediment = new SedimentSimulation(liquid);
  const solute = new SoluteSimulation(liquid, {
    rules: [{ materialId: 1, solubility: 1, dissolveRate: 0, precipitateRate: 0 }]
  });
  const scheduler = new PlanetScheduler(world, { maxPending: 1 });
  const a: VoxelCoord = [0, 0, 0],
    b: VoxelCoord = [1, 0, 0],
    regions = [a, b];
  regions.forEach((p) => scheduler.setMode(p, 'active'));
  liquid.addLiquid(a, 0.1);
  phase.add(a, 0.1);
  liquid.addLiquid(b, 0.19);
  sediment.add(a, 1, 0.02);
  solute.add(a, 1, 0.03);
  scheduler.enqueue(regions);
  expect(liquid.step(scheduler, scheduler.claim()!)).toBe(true);
  return {
    a: liquid.getCell(a),
    b: liquid.getCell(b),
    oil: phase.totals(),
    liquid: liquid.stats(),
    sediment: sediment.totals().get(1),
    solute: solute.totals().get(1)
  };
}

test('minimum transfer keeps small flux at the source without losing phases or carried components', () => {
  const normal = run(0),
    filtered = run(0.001);
  expect(normal.a.amount).toBeLessThan(0.2);
  expect(filtered.a.amount).toBeCloseTo(0.2, 14);
  expect(filtered.b.amount).toBe(0.19);
  expect(filtered.oil.free).toBeCloseTo(0.1, 14);
  expect(filtered.liquid.totalLiquid).toBeCloseTo(0.39, 14);
  expect(filtered.liquid.wetFreeCells).toBe(2);
  expect(filtered.liquid.wetPoreCells).toBe(0);
  expect(filtered.sediment).toBe(0.02);
  expect(filtered.solute).toBe(0.03);
});

test('the threshold also defers porous exchange and density swaps', () => {
  const materials = new MaterialRegistry([
    {
      id: 1,
      name: 'soil',
      density: 1,
      hardness: 1,
      porosity: 0.5,
      permeability: 1,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    }
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 1 }),
    chunkSize: 1,
    maxChunks: 3
  });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.1,
    mobility: 10,
    minTransfer: 1,
    gravity: { type: 'constant', vector: [0, -1, 0] }
  });
  const phase = new ImmiscibleSimulation(liquid, {
    primaryDensity: 1,
    secondaryDensity: 0.5,
    secondaryViscosity: 1,
    separationRate: 10
  });
  const scheduler = new PlanetScheduler(world, { maxPending: 1 });
  const top: VoxelCoord = [0, 1, 0],
    bottom: VoxelCoord = [0, 0, 0],
    pore: VoxelCoord = [1, 0, 0],
    regions = [top, bottom, pore];
  regions.forEach((p) => scheduler.setMode(p, 'active'));
  world.addSolid(pore, 1, 255);
  liquid.addLiquid(top, 1);
  phase.add(bottom, 1);
  for (const simulation of [liquid, phase]) {
    scheduler.advanceTick();
    scheduler.enqueue(regions);
    expect(simulation.step(scheduler, scheduler.claim()!)).toBe(true);
  }
  expect(liquid.getPoreCell(pore).amount).toBe(0);
  expect(phase.getCell(top).secondary).toBe(0);
  expect(phase.getCell(bottom).secondary).toBe(1);
  expect(liquid.stats().totalLiquid).toBe(2);
});

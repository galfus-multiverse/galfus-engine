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

function setup(maxMaterialsPerChunk = 8) {
  const base = {
    density: 1,
    hardness: 1,
    porosity: 0.5,
    permeability: 1,
    compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 },
    erosion: { threshold: 0, rate: 2550, settlingRate: 0 }
  };
  const materials = new MaterialRegistry([
    { id: 1, name: 'salt', ...base },
    { id: 2, name: 'mineral', ...base }
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 4 }),
    chunkSize: 1,
    maxChunks: 8
  });
  const scheduler = new PlanetScheduler(world, { maxPending: 4 });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.1,
    mobility: 10,
    gravity: { type: 'constant', vector: [0, -1, 0] }
  });
  const solute = new SoluteSimulation(liquid, {
    maxMaterialsPerChunk,
    rules: [
      { materialId: 1, solubility: 0.5, dissolveRate: 255, precipitateRate: 255 },
      { materialId: 2, solubility: 0.5, dissolveRate: 0, precipitateRate: 0 }
    ]
  });
  return { world, scheduler, liquid, solute };
}
function step(
  scheduler: PlanetScheduler,
  what: LiquidSimulation | SoluteSimulation | SedimentSimulation,
  regions: VoxelCoord[]
) {
  scheduler.advanceTick();
  scheduler.enqueue(regions);
  const lease = scheduler.claim();
  if (!lease || !what.step(scheduler, lease)) throw new Error('Step did not commit');
}
function close(
  world: VoxelWorld,
  scheduler: PlanetScheduler,
  liquid: LiquidSimulation,
  solute: SoluteSimulation
) {
  solute.dispose({ discard: true });
  liquid.dispose({ discard: true });
  scheduler.dispose();
  world.dispose();
}

describe('single-phase dissolved materials', () => {
  test('dissolves configured solid and preserves material mass', () => {
    const { world, scheduler, liquid, solute } = setup();
    const solid: VoxelCoord = [0, 0, 0],
      water: VoxelCoord = [0, 1, 0],
      inert: VoxelCoord = [1, 0, 0];
    const regions = [solid, water, inert];
    regions.forEach((p) => scheduler.setMode(p, 'active'));
    world.addSolid(solid, 1, 255);
    world.addSolid(inert, 2, 255);
    liquid.addLiquid(water, 0.5);
    step(scheduler, solute, regions);
    expect(world.getCell(solid).occupancy).toBeLessThan(255);
    expect(world.getCell(inert).occupancy).toBe(255);
    expect(solute.getMass(water, 1)).toBeGreaterThan(0);
    expect(world.getCell(solid).occupancy / 255 + solute.getMass(water, 1)).toBeCloseTo(1, 12);
    close(world, scheduler, liquid, solute);
  });
  test('supersaturated liquid precipitates only into compatible capacity', () => {
    const { world, scheduler, liquid, solute } = setup();
    const water: VoxelCoord = [0, 1, 0],
      floor: VoxelCoord = [0, 0, 0];
    scheduler.setMode(water, 'active');
    scheduler.setMode(floor, 'active');
    liquid.addLiquid(water, 1);
    solute.add(water, 1, 0.5);
    liquid.removeLiquid(water, 0.8);
    step(scheduler, solute, [water, floor]);
    expect(world.getCell(floor).occupancy).toBeGreaterThan(0);
    expect(world.getCell(floor).occupancy / 255 + solute.getMass(water, 1)).toBeCloseTo(0.5, 12);
    close(world, scheduler, liquid, solute);
  });
  test('solute and sediment coexist while solute enters porous material', () => {
    const { world, scheduler, liquid, solute } = setup();
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0];
    scheduler.setMode(top, 'active');
    scheduler.setMode(bottom, 'active');
    world.addSolid(bottom, 1, 255);
    liquid.addLiquid(top, 1);
    solute.add(top, 1, 0.2);
    const sediment = new SedimentSimulation(liquid);
    sediment.add(top, 2, 0.1);
    step(scheduler, liquid, [top, bottom]);
    expect(solute.getMass(bottom, 1, 'pore')).toBeGreaterThan(0);
    expect(solute.totals().get(1) ?? 0).toBeCloseTo(0.2, 12);
    expect(sediment.getMass(top, 2)).toBe(0.1);
    const poreWater = liquid.getPoreCell(bottom).amount;
    liquid.removePoreLiquid(bottom, poreWater);
    expect(() => world.removeSolid(bottom, 255)).toThrow('pore solute');
    const poreSolute = solute.getMass(bottom, 1, 'pore');
    solute.remove(bottom, 1, poreSolute, 'pore');
    world.removeSolid(bottom, 255);
    sediment.dispose({ discard: true });
    close(world, scheduler, liquid, solute);
  });
  test('failed solute transport rolls back liquid and sediment', () => {
    const { world, scheduler, liquid, solute } = setup(1);
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0];
    scheduler.setMode(top, 'active');
    scheduler.setMode(bottom, 'active');
    liquid.addLiquid(top, 0.8);
    liquid.addLiquid(bottom, 0.2);
    solute.add(top, 1, 0.2);
    solute.add(bottom, 2, 0.05);
    const sediment = new SedimentSimulation(liquid);
    sediment.add(top, 2, 0.1);
    scheduler.enqueue([top, bottom]);
    expect(() => liquid.step(scheduler, scheduler.claim()!)).toThrow('material limit');
    expect(liquid.getCell(top).amount).toBe(0.8);
    expect(liquid.getCell(bottom).amount).toBe(0.2);
    expect(solute.getMass(top, 1)).toBe(0.2);
    expect(sediment.getMass(top, 2)).toBe(0.1);
    expect(scheduler.pendingCount).toBe(1);
    sediment.dispose({ discard: true });
    close(world, scheduler, liquid, solute);
  });
  test('free and pore solute remain conserved over repeated steps', () => {
    const { world, scheduler, liquid, solute } = setup();
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0];
    scheduler.setMode(top, 'active');
    scheduler.setMode(bottom, 'active');
    world.addSolid(bottom, 1, 255);
    liquid.addLiquid(top, 1);
    solute.add(top, 1, 0.2);
    for (let i = 0; i < 10000; i++) step(scheduler, liquid, [top, bottom]);
    expect(solute.totals().get(1) ?? 0).toBeCloseTo(0.2, 10);
    expect(solute.getMass(bottom, 1, 'pore')).toBeGreaterThan(0);
    expect(liquid.stats().totalLiquid).toBeCloseTo(1, 10);
    close(world, scheduler, liquid, solute);
  });
  test('erosion defers instead of stranding retained pore solute', () => {
    const { world, scheduler, liquid, solute } = setup();
    const solid: VoxelCoord = [0, 0, 0],
      water: VoxelCoord = [1, 0, 0],
      end: VoxelCoord = [2, 0, 0],
      regions = [solid, water, end];
    regions.forEach((p) => scheduler.setMode(p, 'active'));
    world.addSolid(solid, 1, 255);
    liquid.addLiquid(water, 0.8);
    liquid.addLiquid(end, 0.2);
    solute.add(water, 1, 0.2);
    const sediment = new SedimentSimulation(liquid);
    step(scheduler, liquid, regions);
    expect(solute.getMass(solid, 1, 'pore')).toBeGreaterThan(0);
    const held = liquid.getPoreCell(solid).amount;
    if (held > 0) liquid.removePoreLiquid(solid, held);
    step(scheduler, sediment, regions);
    expect(world.getCell(solid).occupancy).toBe(255);
    expect(solute.getMass(solid, 1, 'pore')).toBeGreaterThan(0);
    sediment.dispose({ discard: true });
    close(world, scheduler, liquid, solute);
  });
});

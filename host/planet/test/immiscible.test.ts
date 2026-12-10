import { describe, expect, test } from 'bun:test';
import {
  buildLiquidMesh,
  createFlatGenerator,
  ImmiscibleSimulation,
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  SedimentSimulation,
  SoluteSimulation,
  VoxelWorld
} from '../src';
import type { LiquidGravity, VoxelCoord } from '../src';

function setup(
  gravity: LiquidGravity = { type: 'constant', vector: [0, -1, 0] },
  minTransfer = 0,
  secondaryViscosity = 1
) {
  const base = {
    density: 1,
    hardness: 1,
    porosity: 0.5,
    permeability: 1,
    compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 },
    erosion: { threshold: 0, rate: 1, settlingRate: 0 }
  };
  const materials = new MaterialRegistry([
    { id: 1, name: 'salt', ...base },
    { id: 2, name: 'other', ...base }
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 1 }),
    chunkSize: 1,
    maxChunks: 8
  });
  const scheduler = new PlanetScheduler(world, { maxPending: 4 });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.1,
    mobility: 10,
    gravity,
    minTransfer
  });
  const phases = new ImmiscibleSimulation(liquid, {
    primaryDensity: 1,
    secondaryDensity: 0.5,
    secondaryViscosity,
    separationRate: 10
  });
  return { world, scheduler, liquid, phases };
}
function step(
  scheduler: PlanetScheduler,
  simulation: LiquidSimulation | ImmiscibleSimulation,
  regions: VoxelCoord[]
) {
  scheduler.advanceTick();
  scheduler.enqueue(regions);
  expect(simulation.step(scheduler, scheduler.claim()!)).toBe(true);
}

describe('immiscible liquids', () => {
  test('a pure secondary phase has its own free-flow resistance', () => {
    const { world, scheduler, liquid, phases } = setup(undefined, 0, 20);
    const source: VoxelCoord = [0, 0, 0],
      side: VoxelCoord = [1, 0, 0],
      below: VoxelCoord = [0, -1, 0];
    const regions = [source, side, below];
    try {
      for (const region of regions) scheduler.setMode(region, 'active');
      phases.add(source, 0.5);
      step(scheduler, liquid, regions);
      expect(phases.getCell(side).secondary).toBeCloseTo(0.5 / 120, 12);
      expect(phases.getCell(below).secondary).toBeCloseTo(1.5 / 120, 12);
      expect(phases.totals().free).toBeCloseTo(0.5, 12);
    } finally {
      for (const region of regions) {
        const amount = phases.getCell(region).secondary;
        if (amount) phases.remove(region, amount);
      }
      phases.dispose();
      liquid.dispose();
      scheduler.dispose();
      world.dispose();
    }
  });

  test('separates in full cells and carries primary solute and sediment', () => {
    const { scheduler, liquid, phases } = setup();
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0],
      regions = [top, bottom];
    regions.forEach((p) => scheduler.setMode(p, 'active'));
    liquid.addLiquid(top, 1);
    phases.add(bottom, 1);
    const solute = new SoluteSimulation(liquid, {
      rules: [{ materialId: 1, solubility: 1, dissolveRate: 0, precipitateRate: 0 }]
    });
    const sediment = new SedimentSimulation(liquid);
    solute.add(top, 1, 0.2);
    sediment.add(top, 1, 0.1);
    for (let i = 0; i < 100; i++) step(scheduler, phases, regions);
    expect(phases.getCell(top).secondary).toBeGreaterThan(0.5);
    expect(phases.getCell(bottom).primary).toBeGreaterThan(0.5);
    expect(solute.getMass(bottom, 1)).toBeGreaterThan(0);
    expect(sediment.getMass(bottom, 1)).toBeGreaterThan(0);
    expect(solute.totals().get(1)).toBeCloseTo(0.2, 12);
    expect(sediment.totals().get(1)).toBeCloseTo(0.1, 12);
    expect(phases.totals().free).toBeCloseTo(1, 12);
    expect(phases.getCell(top).secondaryFlow[1]).toBeGreaterThan(0);
    expect(phases.getCell(top).primaryFlow[1]).toBeLessThan(0);
    const primaryMesh = buildLiquidMesh(phases.primarySurface, bottom);
    const secondaryMesh = buildLiquidMesh(phases.secondarySurface, top);
    expect(primaryMesh.positions.length).toBeGreaterThan(0);
    expect(secondaryMesh.positions.length).toBeGreaterThan(0);
    expect(secondaryMesh.uv1.some((value) => value !== 0)).toBe(true);
  });
  test('moves both phases with bulk flow while preserving primary tracers', () => {
    const { scheduler, liquid, phases } = setup();
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0],
      regions = [top, bottom];
    regions.forEach((p) => scheduler.setMode(p, 'active'));
    liquid.addLiquid(top, 0.5);
    phases.add(top, 0.5);
    const solute = new SoluteSimulation(liquid, {
      rules: [{ materialId: 1, solubility: 1, dissolveRate: 0, precipitateRate: 0 }]
    });
    solute.add(top, 1, 0.2);
    step(scheduler, liquid, regions);
    expect(phases.getCell(bottom).secondary).toBeGreaterThan(0);
    expect(solute.getMass(bottom, 1)).toBeGreaterThan(0);
    expect(phases.totals().free).toBeCloseTo(0.5, 12);
    expect(solute.totals().get(1)).toBeCloseTo(0.2, 12);
    expect(() => liquid.removeLiquid(top, 1)).toThrow();
  });
  test('agitation and resting settle the dispersed fraction', () => {
    const { scheduler, liquid, phases } = setup();
    const p: VoxelCoord = [0, 0, 0];
    scheduler.setMode(p, 'active');
    liquid.addLiquid(p, 0.5);
    phases.add(p, 0.5);
    phases.agitate(p, 1);
    expect(phases.getCell(p).dispersed).toBeCloseTo(0.5);
    step(scheduler, phases, [p]);
    expect(phases.getCell(p).dispersed).toBe(0);
    expect(phases.getCell(p).secondary).toBe(0.5);
  });
  test('separates toward the outside of radial gravity', () => {
    const { scheduler, liquid, phases } = setup({ type: 'radial', center: [0, 0, 0], strength: 1 });
    const inner: VoxelCoord = [0, 0, 0],
      outer: VoxelCoord = [1, 0, 0],
      regions = [inner, outer];
    regions.forEach((p) => scheduler.setMode(p, 'active'));
    phases.add(inner, 1);
    liquid.addLiquid(outer, 1);
    for (let i = 0; i < 100; i++) step(scheduler, phases, regions);
    expect(phases.getCell(outer).secondary).toBeGreaterThan(0.5);
    expect(phases.totals().free).toBeCloseTo(1, 12);
  });
  test('transports mixtures through pores without losing solute or either liquid', () => {
    const { world, scheduler, liquid, phases } = setup();
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0],
      regions = [top, bottom];
    regions.forEach((p) => scheduler.setMode(p, 'active'));
    world.addSolid(bottom, 1, 255);
    liquid.addLiquid(top, 0.5);
    phases.add(top, 0.5);
    phases.agitate(top, 0.5);
    const solute = new SoluteSimulation(liquid, {
      rules: [{ materialId: 1, solubility: 1, dissolveRate: 0, precipitateRate: 0 }]
    });
    solute.add(top, 1, 0.2);
    for (let i = 0; i < 100; i++) step(scheduler, liquid, regions);
    expect(phases.totals().pore).toBeGreaterThan(0);
    expect(solute.getMass(bottom, 1, 'pore')).toBeGreaterThan(0);
    expect(phases.totals().free + phases.totals().pore).toBeCloseTo(0.5, 10);
    expect(solute.totals().get(1)).toBeCloseTo(0.2, 10);
    expect(liquid.stats().totalLiquid).toBeCloseTo(1, 10);
    expect(phases.getCell(bottom, 'pore').dispersed).toBeGreaterThan(0);
  });
  test('rejects a failed secondary injection and keeps inventory intact', () => {
    const { liquid, phases } = setup();
    const p: VoxelCoord = [0, 0, 0];
    liquid.addLiquid(p, 1);
    expect(() => phases.add(p, 0.1)).toThrow('capacity');
    expect(phases.totals().free).toBe(0);
    expect(liquid.getCell(p).amount).toBe(1);
  });
  test('distinct solvents carry their own solutes during density separation', () => {
    const { scheduler, liquid, phases } = setup();
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0],
      regions = [top, bottom];
    regions.forEach((p) => scheduler.setMode(p, 'active'));
    liquid.addLiquid(top, 1);
    phases.add(bottom, 1);
    const rule = { materialId: 1, solubility: 1, dissolveRate: 0, precipitateRate: 0 };
    const waterSolute = new SoluteSimulation(liquid, { rules: [rule] });
    const oilSolute = new SoluteSimulation(liquid, { phase: 'secondary', rules: [rule] });
    waterSolute.add(top, 1, 0.2);
    oilSolute.add(bottom, 1, 0.3);
    expect(() => oilSolute.add(top, 1, 0.1)).toThrow('Solubility');
    for (let i = 0; i < 100; i++) step(scheduler, phases, regions);
    expect(waterSolute.getMass(bottom, 1)).toBeGreaterThan(0);
    expect(oilSolute.getMass(top, 1)).toBeGreaterThan(0);
    expect(waterSolute.totals().get(1)).toBeCloseTo(0.2, 12);
    expect(oilSolute.totals().get(1)).toBeCloseTo(0.3, 12);
    expect(() => phases.dispose()).toThrow();
  });
  test('secondary viscosity slows pure liquid entering porous material', () => {
    const run = (viscosity: number) => {
      const { world, scheduler, liquid, phases: original } = setup();
      original.dispose();
      const phases = new ImmiscibleSimulation(liquid, {
        primaryDensity: 1,
        secondaryDensity: 0.5,
        secondaryViscosity: viscosity,
        separationRate: 1
      });
      const top: VoxelCoord = [0, 1, 0],
        bottom: VoxelCoord = [0, 0, 0],
        regions = [top, bottom];
      regions.forEach((p) => scheduler.setMode(p, 'active'));
      world.addSolid(bottom, 1, 255);
      phases.add(top, 1);
      step(scheduler, liquid, regions);
      return phases.totals().pore;
    };
    expect(run(10)).toBeLessThan(run(1));
  });
  test('pore filtering retains rejected solutes while allowed components enter', () => {
    const { world, scheduler, liquid, phases } = setup();
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0],
      regions = [top, bottom];
    regions.forEach((p) => scheduler.setMode(p, 'active'));
    world.addSolid(bottom, 1, 255);
    liquid.addLiquid(top, 0.5);
    phases.add(top, 0.5);
    const solute = new SoluteSimulation(liquid, {
      rules: [
        {
          materialId: 1,
          solubility: 1,
          dissolveRate: 0,
          precipitateRate: 0,
          minPorePermeability: 2
        },
        {
          materialId: 2,
          solubility: 1,
          dissolveRate: 0,
          precipitateRate: 0,
          minPorePermeability: 0.5
        }
      ]
    });
    solute.add(top, 1, 0.2);
    solute.add(top, 2, 0.2);
    step(scheduler, liquid, regions);
    expect(solute.getMass(bottom, 1, 'pore')).toBe(0);
    expect(solute.getMass(bottom, 2, 'pore')).toBeGreaterThan(0);
    expect(solute.totals().get(1)).toBeCloseTo(0.2, 12);
    expect(solute.totals().get(2)).toBeCloseTo(0.2, 12);
  });
  test('pore cutoff retains viscous secondary liquid while primary liquid and its solute enter', () => {
    const { world, scheduler, liquid, phases: original } = setup();
    original.dispose();
    const phases = new ImmiscibleSimulation(liquid, {
      primaryDensity: 1,
      secondaryDensity: 0.5,
      secondaryViscosity: 5,
      separationRate: 1,
      minPorePermeability: 2
    });
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0],
      regions = [top, bottom];
    regions.forEach((p) => scheduler.setMode(p, 'active'));
    world.addSolid(bottom, 1, 255);
    liquid.addLiquid(top, 0.5);
    phases.add(top, 0.5);
    const rule = { materialId: 1, solubility: 1, dissolveRate: 0, precipitateRate: 0 };
    const waterSolute = new SoluteSimulation(liquid, { rules: [rule] });
    const oilSolute = new SoluteSimulation(liquid, { phase: 'secondary', rules: [rule] });
    waterSolute.add(top, 1, 0.2);
    oilSolute.add(top, 1, 0.2);
    for (let i = 0; i < 10000; i++) {
      step(scheduler, liquid, regions);
      step(scheduler, phases, regions);
    }
    expect(liquid.getPoreCell(bottom).amount).toBeGreaterThan(0);
    expect(phases.getCell(bottom, 'pore').secondary).toBe(0);
    expect(phases.totals().free).toBeCloseTo(0.5, 10);
    expect(waterSolute.getMass(bottom, 1, 'pore')).toBeGreaterThan(0);
    expect(oilSolute.getMass(bottom, 1, 'pore')).toBe(0);
    expect(waterSolute.totals().get(1)).toBeCloseTo(0.2, 10);
    expect(oilSolute.totals().get(1)).toBeCloseTo(0.2, 10);
  });
  test('a component capacity failure rolls back the whole phase exchange and requeues it', () => {
    const { scheduler, liquid, phases } = setup();
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0],
      regions = [top, bottom];
    regions.forEach((p) => scheduler.setMode(p, 'active'));
    phases.add(top, 0.5);
    const rules = [1, 2].map((materialId) => ({
      materialId,
      solubility: 1,
      dissolveRate: 0,
      precipitateRate: 0
    }));
    const solute = new SoluteSimulation(liquid, {
      phase: 'secondary',
      maxMaterialsPerChunk: 1,
      rules
    });
    solute.add(top, 2, 0.1);
    phases.remove(top, 0.5);
    liquid.addLiquid(top, 1);
    phases.add(bottom, 1);
    solute.add(bottom, 1, 0.1);
    scheduler.enqueue(regions);
    expect(() => phases.step(scheduler, scheduler.claim()!)).toThrow('material limit');
    expect(scheduler.pendingCount).toBe(1);
    expect(phases.getCell(bottom).secondary).toBe(1);
    expect(phases.getCell(top).secondary).toBe(0);
    expect(solute.getMass(bottom, 1)).toBe(0.1);
    expect(solute.getMass(top, 2)).toBe(0.1);
  });
  test('a failed solute transport rolls back the resumed free-and-pore phase draft', () => {
    const { world, scheduler, liquid, phases: original } = setup();
    original.dispose();
    const phases = new ImmiscibleSimulation(liquid, {
      primaryDensity: 1,
      secondaryDensity: 0.5,
      secondaryViscosity: 1,
      separationRate: 1,
      minPorePermeability: 0.4
    });
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0],
      regions = [top, bottom];
    regions.forEach((p) => scheduler.setMode(p, 'active'));
    world.addSolid(bottom, 1, 128);
    liquid.addLiquid(top, 0.4);
    phases.add(top, 0.4);
    liquid.addLiquid(bottom, 0.1);
    phases.add(bottom, 0.1);
    const rules = [1, 2].map((materialId) => ({
      materialId,
      solubility: 1,
      dissolveRate: 0,
      precipitateRate: 0
    }));
    const solute = new SoluteSimulation(liquid, {
      phase: 'secondary',
      maxMaterialsPerChunk: 1,
      rules
    });
    solute.add(top, 1, 0.1);
    solute.add(bottom, 2, 0.05);
    const before = regions.map((p) => ({
      liquid: liquid.getCell(p),
      pore: liquid.getPoreCell(p),
      phase: phases.getCell(p)
    }));
    const revision = world.revision;
    scheduler.enqueue(regions);
    expect(() => liquid.step(scheduler, scheduler.claim()!)).toThrow('material limit');
    expect(
      regions.map((p) => ({
        liquid: liquid.getCell(p),
        pore: liquid.getPoreCell(p),
        phase: phases.getCell(p)
      }))
    ).toEqual(before);
    expect(solute.getMass(top, 1)).toBe(0.1);
    expect(solute.getMass(bottom, 2)).toBe(0.05);
    expect(world.revision).toBe(revision);
    expect(scheduler.pendingCount).toBe(1);
  });
  test('each solvent dissolves only its configured materials', () => {
    const { world, scheduler, liquid, phases } = setup();
    const solid: VoxelCoord = [0, 0, 0],
      oil: VoxelCoord = [0, 1, 0],
      eligible: VoxelCoord = [1, 1, 0],
      regions = [solid, oil, eligible];
    regions.forEach((p) => scheduler.setMode(p, 'active'));
    world.addSolid(solid, 1, 255);
    world.addSolid(eligible, 2, 255);
    phases.add(oil, 1);
    const waterSolute = new SoluteSimulation(liquid, {
      rules: [{ materialId: 1, solubility: 1, dissolveRate: 255, precipitateRate: 0 }]
    });
    const oilSolute = new SoluteSimulation(liquid, {
      phase: 'secondary',
      rules: [{ materialId: 2, solubility: 1, dissolveRate: 255, precipitateRate: 0 }]
    });
    scheduler.enqueue(regions);
    expect(waterSolute.step(scheduler, scheduler.claim()!)).toBe(true);
    scheduler.advanceTick();
    scheduler.enqueue(regions);
    expect(oilSolute.step(scheduler, scheduler.claim()!)).toBe(true);
    expect(world.getCell(solid).occupancy).toBe(255);
    expect(waterSolute.getMass(oil, 1)).toBe(0);
    expect(oilSolute.getMass(oil, 2)).toBeGreaterThan(0);
    expect(world.getCell(eligible).occupancy / 255 + oilSolute.getMass(oil, 2)).toBeCloseTo(1, 12);
  });
  test('paused and omitted regions remain closed boundaries', () => {
    const { scheduler, liquid, phases } = setup();
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0];
    scheduler.setMode(top, 'active');
    scheduler.setMode(bottom, 'paused');
    liquid.addLiquid(top, 1);
    phases.add(bottom, 1);
    step(scheduler, phases, [top]);
    expect(phases.getCell(top).secondary).toBe(0);
    scheduler.enqueue([top, bottom]);
    scheduler.advanceTick();
    expect(scheduler.claim()).toBeUndefined();
    scheduler.setMode(bottom, 'active');
    expect(phases.step(scheduler, scheduler.claim()!)).toBe(true);
    expect(phases.getCell(top).secondary).toBeGreaterThan(0);
  });
  test.each([0, 0.001])(
    'mixed bulk and pore transport conserve inventories over 10000 cycles with minTransfer=%f',
    (minTransfer) => {
      const { world, scheduler, liquid, phases } = setup(undefined, minTransfer);
      const top: VoxelCoord = [0, 1, 0],
        bottom: VoxelCoord = [0, 0, 0],
        regions = [top, bottom];
      regions.forEach((p) => scheduler.setMode(p, 'active'));
      world.addSolid(bottom, 1, 128);
      liquid.addLiquid(top, 0.5);
      phases.add(top, 0.5);
      const solute = new SoluteSimulation(liquid, {
        rules: [{ materialId: 1, solubility: 1, dissolveRate: 0, precipitateRate: 0 }]
      });
      solute.add(top, 1, 0.2);
      for (let i = 0; i < 10000; i++) {
        step(scheduler, liquid, regions);
        step(scheduler, phases, regions);
      }
      expect(phases.totals().free + phases.totals().pore).toBeCloseTo(0.5, 8);
      expect(liquid.stats().totalLiquid).toBeCloseTo(1, 8);
      expect(solute.totals().get(1)).toBeCloseTo(0.2, 8);
    }
  );
});

import { expect, test } from 'bun:test';
import {
  createFlatGenerator,
  ImmiscibleSimulation,
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  SedimentSimulation,
  SoluteSimulation,
  type VoxelCoord,
  VoxelWorld
} from '../src';

test('sparse and dense execution agree with two liquids, sediment, and solute', () => {
  const create = () => {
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
      chunkSize: 8,
      maxChunks: 2
    });
    const liquid = new LiquidSimulation(world, {
      stepSeconds: 0.1,
      gravity: { type: 'constant', vector: [0.5, -1, 0.25] }
    });
    const phase = new ImmiscibleSimulation(liquid, {
      primaryDensity: 1,
      secondaryDensity: 0.5,
      secondaryViscosity: 2,
      separationRate: 1,
      minPorePermeability: 0.4
    });
    const sediment = new SedimentSimulation(liquid);
    const solute = new SoluteSimulation(liquid, {
      rules: [{ materialId: 1, solubility: 1, dissolveRate: 0, precipitateRate: 0 }]
    });
    const scheduler = new PlanetScheduler(world, { maxPending: 1 });
    const regions: VoxelCoord[] = [
      [0, 0, 0],
      [1, 0, 0]
    ];
    for (const region of regions) scheduler.setMode(region, 'active');
    world.addSolid([8, 3, 3], 1, 128);
    liquid.addLiquid([7, 3, 3], 0.4);
    phase.add([7, 3, 3], 0.2);
    liquid.addPoreLiquid([8, 3, 3], 0.1);
    phase.add([8, 3, 3], 0.05, 'pore');
    sediment.add([7, 3, 3], 1, 0.03);
    solute.add([7, 3, 3], 1, 0.04);
    return { world, liquid, phase, sediment, solute, scheduler, regions };
  };
  const sparse = create(),
    dense = create();
  try {
    for (let tick = 0; tick < 12; tick++) {
      for (const scene of [sparse, dense])
        for (const simulation of [scene.liquid, scene.phase]) {
          if (scene === dense) {
            const chunks = (
              scene.liquid as unknown as { chunks: Map<string, { active: Set<number> }> }
            ).chunks;
            for (let i = 0; i < 80; i++) chunks.get('0,0,0')!.active.add(i);
          }
          scene.scheduler.advanceTick();
          scene.scheduler.enqueue(scene.regions);
          expect(simulation.step(scene.scheduler, scene.scheduler.claim()!)).toBe(true);
        }
      for (let x = 5; x <= 10; x++)
        for (let y = 1; y <= 5; y++)
          for (let z = 1; z <= 5; z++) {
            const p: VoxelCoord = [x, y, z];
            expect(sparse.liquid.getCell(p)).toEqual(dense.liquid.getCell(p));
            expect(sparse.liquid.getPoreCell(p)).toEqual(dense.liquid.getPoreCell(p));
            expect(sparse.phase.getCell(p)).toEqual(dense.phase.getCell(p));
            expect(sparse.phase.getCell(p, 'pore')).toEqual(dense.phase.getCell(p, 'pore'));
            expect(sparse.sediment.getMass(p, 1)).toBe(dense.sediment.getMass(p, 1));
            expect(sparse.solute.getMass(p, 1)).toBe(dense.solute.getMass(p, 1));
            expect(sparse.solute.getMass(p, 1, 'pore')).toBe(dense.solute.getMass(p, 1, 'pore'));
          }
    }
  } finally {
    for (const scene of [sparse, dense]) {
      scene.solute.dispose({ discard: true });
      scene.sediment.dispose({ discard: true });
      for (let x = 0; x < 16; x++)
        for (let y = 0; y < 8; y++)
          for (let z = 0; z < 8; z++) {
            const p: VoxelCoord = [x, y, z];
            for (const compartment of ['free', 'pore'] as const) {
              const amount = scene.phase.getCell(p, compartment).secondary;
              if (amount) {
                const total =
                  compartment === 'pore'
                    ? scene.liquid.getPoreCell(p).amount
                    : scene.liquid.getCell(p).amount;
                if (amount > total) {
                  const padding = amount - total + Number.EPSILON;
                  if (compartment === 'pore') scene.liquid.addPoreLiquid(p, padding);
                  else scene.liquid.addLiquid(p, padding);
                }
                scene.phase.remove(p, amount, compartment);
              }
            }
          }
      scene.phase.dispose();
      scene.liquid.dispose({ discard: true });
      scene.scheduler.dispose();
      scene.world.dispose();
    }
  }
});

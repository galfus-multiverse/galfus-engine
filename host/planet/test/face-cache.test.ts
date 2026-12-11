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

function simulate(maxCachedFaces: number) {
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
    chunkSize: 2,
    maxChunks: 8
  });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.05,
    maxCachedFaces,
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
  const scheduler = new PlanetScheduler(world, { maxPending: 2 });
  const regions: VoxelCoord[] = [],
    positions: VoxelCoord[] = [];
  for (let z = -1; z <= 0; z++)
    for (let y = -1; y <= 0; y++)
      for (let x = -1; x <= 0; x++) {
        const coord: VoxelCoord = [x, y, z];
        regions.push(coord);
        scheduler.setMode(coord, 'active');
        for (let dz = 0; dz < 2; dz++)
          for (let dy = 0; dy < 2; dy++)
            for (let dx = 0; dx < 2; dx++) {
              const p: VoxelCoord = [x * 2 + dx, y * 2 + dy, z * 2 + dz];
              positions.push(p);
              const index = positions.length;
              if (index % 3 === 0) {
                world.addSolid(p, 1, 128);
                liquid.addPoreLiquid(p, 0.1);
              }
              if (index % 2 === 0) {
                liquid.addLiquid(p, 0.2);
                phase.add(p, 0.1);
                sediment.add(p, 1, 0.03);
                solute.add(p, 1, 0.04);
              }
            }
      }
  for (let i = 0; i < 20; i++)
    for (const simulation of [liquid, phase]) {
      scheduler.advanceTick();
      scheduler.enqueue(regions);
      const lease = scheduler.claim();
      if (!lease || !simulation.step(scheduler, lease)) throw new Error('Step failed');
    }
  return positions.map((p) => ({
    free: liquid.getCell(p),
    pore: liquid.getPoreCell(p),
    phase: phase.getCell(p),
    porePhase: phase.getCell(p, 'pore'),
    sediment: sediment.getMass(p, 1),
    solute: solute.getMass(p, 1),
    poreSolute: solute.getMass(p, 1, 'pore')
  }));
}

test('cached, disabled and capacity-limited face traversal publish the same mixed state', () => {
  const reference = simulate(0);
  expect(simulate(2)).toEqual(reference);
  expect(simulate(65536)).toEqual(reference);
});

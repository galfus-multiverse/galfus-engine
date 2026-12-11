import {
  type LiquidMeshOptions,
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  type VoxelCoord,
  type VoxelGenerator,
  VoxelWorld
} from '@galfus/planet';

export const AQUARIUM_TERRAIN_MESH = { smoothing: 0.35, connectivity: 0.5 };
export const AQUARIUM_LIQUID_MESH = {
  surfaceThreshold: 0.025,
  smoothing: 0.2,
  connectivity: 0.2,
  solidMeshOptions: AQUARIUM_TERRAIN_MESH
} satisfies LiquidMeshOptions;

const HORIZONTAL = [-2, -1, 0, 1] as const;
/** Four by four horizontal chunks and two vertical layers. */
export const AQUARIUM_REGIONS: readonly VoxelCoord[] = HORIZONTAL.flatMap((x) =>
  HORIZONTAL.flatMap((z) => [-1, 0].map((y) => [x, y, z] as const))
);

/** Finite cutaway tank with a raised shelf and impermeable boundaries. */
export function createAquariumWorld() {
  const generator: VoxelGenerator = {
    version: 'demo-aquarium-v1',
    sample([x, y, z]) {
      const inside = x >= -16 && x < 16 && z >= -16 && z < 16 && y >= -8 && y < 8;
      if (!inside) return { materialId: 0, occupancy: 0, compaction: 0 };
      const wall = (x === -16 || x === 15 || z === -16 || z === 15) && y <= 6;
      const floor = y <= -5;
      const shelf = x >= -12 && x <= -5 && z >= -9 && z <= 8 && y >= -4 && y <= 0;
      if (!wall && !floor && !shelf) return { materialId: 0, occupancy: 0, compaction: 0 };
      const materialId = wall || y <= -7 ? 1 : y === -5 || (shelf && y === 0) ? 3 : 2;
      return { materialId, occupancy: 255, compaction: 0 };
    }
  };
  const materials = new MaterialRegistry([
    {
      id: 1,
      name: 'stone',
      density: 2.2,
      hardness: 3,
      porosity: 0,
      permeability: 0,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    },
    {
      id: 2,
      name: 'soil',
      density: 1.8,
      hardness: 2,
      porosity: 0,
      permeability: 0,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    },
    {
      id: 3,
      name: 'sandstone',
      density: 1.6,
      hardness: 1,
      porosity: 0,
      permeability: 0,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    }
  ]);
  const world = new VoxelWorld({
    materials,
    generator,
    chunkSize: 8,
    maxChunks: AQUARIUM_REGIONS.length
  });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.1,
    gravity: { type: 'constant', vector: [0, -1, 0] },
    mobility: 8,
    minTransfer: 0.00001
  });
  const scheduler = new PlanetScheduler(world, {
    maxPending: 1,
    maxRegions: AQUARIUM_REGIONS.length
  });
  for (const region of AQUARIUM_REGIONS) scheduler.setMode(region, 'active');
  const inlet: VoxelCoord[] = [];
  for (let y = 3; y <= 5; y++)
    for (let x = -10; x <= -7; x++) for (let z = -2; z <= 1; z++) inlet.push([x, y, z]);
  for (const position of inlet.slice(0, 12)) liquid.addLiquid(position, 0.75);
  // A small pool makes the basin visible while the elevated water falls into it.
  for (let x = 1; x <= 6; x++) for (let z = -4; z <= 1; z++) liquid.addLiquid([x, -4, z], 0.75);
  let inletEnabled = true,
    drainEnabled = true;
  return {
    world,
    liquid,
    step() {
      scheduler.advanceTick();
      scheduler.enqueue(AQUARIUM_REGIONS);
      const lease = scheduler.claim();
      if (!lease || !liquid.step(scheduler, lease)) throw new Error('Aquarium liquid step failed');
    },
    feedInlet() {
      let added = 0;
      if (inletEnabled) {
        for (let z = -2; z <= 1; z++) {
          const position: VoxelCoord = [-5, 1, z];
          const available = 1 - liquid.getCell(position).amount;
          const amount = Math.min(0.18, available);
          if (amount > 0) {
            liquid.addLiquid(position, amount);
            added += amount;
          }
        }
      }
      // Drain the spillway's receiving basin once it has enough water
      // to show the thicker film at the foot of the wall.
      if (drainEnabled) {
        for (let x = -4; x <= -3; x++)
          for (let z = -4; z <= 3; z++) {
            const position: VoxelCoord = [x, -4, z];
            const excess = liquid.getCell(position).amount - 0.35;
            if (excess > 0) {
              liquid.removeLiquid(position, excess);
              added -= excess;
            }
          }
      }
      return added;
    },
    toggleInlet() {
      inletEnabled = !inletEnabled;
      return inletEnabled;
    },
    toggleDrain() {
      drainEnabled = !drainEnabled;
      return drainEnabled;
    },
    addWater() {
      let added = 0;
      for (const position of inlet) {
        if (added >= 8) break;
        const available =
          1 - world.sampleCell(position).occupancy / 255 - liquid.getCell(position).amount;
        const amount = Math.min(8 - added, available);
        if (amount > 0) {
          liquid.addLiquid(position, amount);
          added += amount;
        }
      }
      return added;
    },
    excavate() {
      let removed = 0;
      for (let x = -7; x <= -5; x++)
        for (let y = -3; y <= 0; y++)
          for (let z = -2; z <= 1; z++) {
            const position: VoxelCoord = [x, y, z];
            const cell = world.getCell(position);
            if (cell.occupancy && liquid.getPoreCell(position).amount === 0) {
              world.removeSolid(position, cell.occupancy);
              removed++;
            }
          }
      return removed;
    },
    dispose() {
      liquid.dispose({ discard: true });
      scheduler.dispose();
      world.dispose();
    }
  };
}

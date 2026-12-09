import {
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  type VoxelCoord,
  type VoxelGenerator,
  VoxelWorld
} from '@galfus/planet';

const CELL_SIZE = 0.5;
const CHUNK_SIZE = 8;
const WATER_LEVEL = -0.15;
const FALL_CENTER_X = -1.25;
const FALL_LIP_Z = -3;
const PUMP_RATE = 0.32;
const HORIZONTAL = [-2, -1, 0, 1] as const;
const ROCK = 1,
  SAND = 2,
  GRASS = 3;
export const LAKE_REGIONS: readonly VoxelCoord[] = HORIZONTAL.flatMap((x) =>
  HORIZONTAL.flatMap((z) => [-1, 0].map((y) => [x, y, z] as const))
);

function basinHeight(x: number, z: number): number {
  const dx = (x - 0.25) / 4.65,
    dz = (z + 0.3) / 3.75;
  const angle = Math.atan2(dz, dx);
  const distance =
    Math.hypot(dx, dz) / (1 + 0.1 * Math.sin(3 * angle) + 0.05 * Math.cos(5 * angle));
  if (distance <= 1) return -1.65 * (1 - distance ** 2);
  const bank = Math.min(1.05, (distance - 1) * 2.2);
  const hill = 0.48 * Math.exp(-((x + 4.7) ** 2 + (z + 3.7) ** 2) / 6);
  return bank + Math.min(1, 4 * (distance - 1)) * hill;
}

export function lakeTerrainHeight(x: number, z: number): number {
  const ground = basinHeight(x, z);
  const behindLip = FALL_LIP_Z - z;
  const fromCentre = Math.abs(x - FALL_CENTER_X);
  if (behindLip < 0 || behindLip >= 2.75 || fromCentre >= 2.05) return ground;
  // A shallow chute runs between raised rock banks to an exposed ledge.
  const shelf = 2.45 + Math.min(0.35, behindLip * 0.23);
  const shoulder = Math.min(0.85, Math.max(0, fromCentre - 0.62) * 2);
  const back = Math.min(0.65, Math.max(0, behindLip - 1) * 1.6);
  const blend = Math.min(1, (2.75 - behindLip) / 0.95, (2.05 - fromCentre) / 0.8);
  return ground + (shelf + Math.max(shoulder, back) - ground) * blend;
}

const generator: VoxelGenerator = {
  version: 'demo-lake-v2',
  sample([x, y, z], cellSize) {
    const wx = (x + 0.5) * cellSize,
      wz = (z + 0.5) * cellSize;
    const edge = Math.hypot(wx / 7.55, wz / 7);
    const height = lakeTerrainHeight(wx, wz);
    const bottom = -3 + 0.7 * edge ** 2;
    const base = y * cellSize;
    const thickness = Math.min(height, base + cellSize) - Math.max(bottom, base);
    const occupancy = edge < 1 ? Math.max(0, Math.round((255 * thickness) / cellSize)) : 0;
    if (!occupancy) return { materialId: 0, occupancy: 0, compaction: 0 };
    const materialId = height >= 1.6 || base < height - 0.85 ? ROCK : height < 0.38 ? SAND : GRASS;
    return { materialId, occupancy, compaction: 0 };
  }
};

/** A small, finite basin seeded to a common water level. */
export function createLakeWorld() {
  const materials = new MaterialRegistry(
    ['rock', 'shore sand', 'grassy soil'].map((name, index) => ({
      id: index + 1,
      name,
      density: 2.2 - index * 0.25,
      hardness: 3 - index,
      porosity: 0,
      permeability: 0,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    }))
  );
  const world = new VoxelWorld({
    materials,
    generator,
    cellSize: CELL_SIZE,
    chunkSize: CHUNK_SIZE,
    maxChunks: LAKE_REGIONS.length
  });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.1,
    gravity: { type: 'constant', vector: [0, -1, 0] },
    mobility: 8,
    minTransfer: 0.0002
  });
  const scheduler = new PlanetScheduler(world, { maxPending: 1, maxRegions: LAKE_REGIONS.length });
  for (const region of LAKE_REGIONS) scheduler.setMode(region, 'active');
  for (let z = -12; z < 12; z++)
    for (let x = -12; x < 12; x++) {
      if (lakeTerrainHeight((x + 0.5) * CELL_SIZE, (z + 0.5) * CELL_SIZE) >= WATER_LEVEL) continue;
      for (let y = -4; y < 0; y++) {
        const position: VoxelCoord = [x, y, z];
        const fraction = Math.min(1, WATER_LEVEL / CELL_SIZE - y);
        const amount = fraction - world.sampleCell(position).occupancy / 255;
        if (amount > 0) liquid.addLiquid(position, amount);
      }
    }

  const freeCapacity = (position: VoxelCoord) =>
    1 - world.sampleCell(position).occupancy / 255 - liquid.getCell(position).amount;

  return {
    world,
    liquid,
    step() {
      scheduler.advanceTick();
      scheduler.enqueue(LAKE_REGIONS);
      const lease = scheduler.claim();
      if (!lease || !liquid.step(scheduler, lease)) throw new Error('Lake liquid step failed');
      // A full outlet throttles its drain, so the pump preserves the total
      // water inventory even when the chute backs up.
      for (const x of [-4, -3, -2]) {
        const outlet: VoxelCoord = [x, 5, -8];
        const drain: VoxelCoord = [x + 2, -4, 0];
        const amount = Math.min(PUMP_RATE, freeCapacity(outlet), liquid.getCell(drain).amount);
        if (amount > 1e-6) {
          liquid.addLiquid(outlet, amount);
          liquid.removeLiquid(drain, amount);
        }
      }
    },
    addWater() {
      let added = 0;
      for (let z = -7; z <= -5; z++)
        for (let x = -2; x <= 2; x++) {
          const position: VoxelCoord = [x, 0, z];
          const amount = Math.min(0.5, freeCapacity(position));
          if (amount > 1e-6) {
            liquid.addLiquid(position, amount);
            added += amount;
          }
        }
      return added;
    },
    dispose() {
      liquid.dispose({ discard: true });
      scheduler.dispose();
      world.dispose();
    }
  };
}

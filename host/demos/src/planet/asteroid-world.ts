import {
  createSphereGenerator,
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  type VoxelCoord,
  type VoxelGenerator,
  VoxelWorld
} from '@galfus/planet';

const REGION_AXIS = [-2, -1, 0, 1] as const;
export const ASTEROID_REGIONS: readonly VoxelCoord[] = REGION_AXIS.flatMap((x) =>
  REGION_AXIS.flatMap((y) => REGION_AXIS.map((z) => [x, y, z] as const))
);

// A long inward curve in the initial camera plane, from the surface to the core.
const curvePoint = (right: number, up: number): VoxelCoord => [
  0.776 * right - 0.298 * up,
  0.883 * up,
  -0.631 * right - 0.367 * up
];
const VEIN_POINTS = [
  curvePoint(0, 11),
  curvePoint(-4, 8.5),
  curvePoint(-7, 5.5),
  curvePoint(-8.5, 1.5),
  curvePoint(-7.5, -2.5),
  curvePoint(-4, -6),
  curvePoint(0, -7.5),
  curvePoint(4, -6),
  curvePoint(6, -3),
  curvePoint(4, -1),
  curvePoint(1, 0)
];
const VEINS: readonly (readonly [VoxelCoord, VoxelCoord])[] = VEIN_POINTS.slice(1).map(
  (point, index) => [VEIN_POINTS[index]!, point] as const
);

/** Distance to a vein segment, sampled at cell centers. */
function distanceToVein([x, y, z]: VoxelCoord, [a, b]: readonly [VoxelCoord, VoxelCoord]): number {
  const dx = b[0] - a[0],
    dy = b[1] - a[1],
    dz = b[2] - a[2];
  const px = x + 0.5 - a[0],
    py = y + 0.5 - a[1],
    pz = z + 0.5 - a[2];
  const t = Math.max(0, Math.min(1, (px * dx + py * dy + pz * dz) / (dx * dx + dy * dy + dz * dz)));
  return Math.hypot(px - dx * t, py - dy * t, pz - dz * t);
}

/** Deterministic branching channels through a sphere; the core knows nothing about this policy. */
export function createAsteroidWorld() {
  const sphere = createSphereGenerator({
    materialId: 1,
    center: [0, 0, 0],
    radius: 12,
    compactionDepth: 12
  });
  const generator: VoxelGenerator = {
    version: 'demo-asteroid-v5',
    sample(position, cellSize) {
      const [x, y, z] = position;
      const cell = sphere.sample(position, cellSize);
      if (cell.occupancy && VEINS.some((vein) => distanceToVein(position, vein) < 1.8))
        return { materialId: 0, occupancy: 0, compaction: 0 };
      if (cell.occupancy && Math.sin(x * 0.9 + z * 1.3 + y * 0.5) > 0.35)
        return { ...cell, materialId: 2 };
      return cell;
    }
  };
  const materials = new MaterialRegistry([
    {
      id: 1,
      name: 'porous rock',
      density: 1.6,
      hardness: 2,
      porosity: 0.32,
      permeability: 0.002,
      compaction: { density: 1.4, hardness: 1.5, porosity: 0.4, permeability: 0.2 }
    },
    {
      id: 2,
      name: 'mineral',
      density: 2.2,
      hardness: 3,
      porosity: 0.1,
      permeability: 0.0005,
      compaction: { density: 1.2, hardness: 1.4, porosity: 0.5, permeability: 0.3 }
    }
  ]);
  const world = new VoxelWorld({ materials, generator, chunkSize: 8, maxChunks: 64 });
  const scheduler = new PlanetScheduler(world, { maxPending: 1, maxRegions: 64 });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.1,
    gravity: { type: 'radial', center: [0, 0, 0], strength: 1 },
    gravityScale: 0.15,
    mobility: 10,
    minTransfer: 0.00001
  });
  for (const region of ASTEROID_REGIONS) scheduler.setMode(region, 'active');
  const inlet: VoxelCoord[] = [];
  const [ix, iy, iz] = VEIN_POINTS[0]!;
  for (let y = Math.floor(iy) - 2; y <= Math.floor(iy) + 1; y++)
    for (let x = Math.floor(ix) - 2; x <= Math.floor(ix) + 2; x++)
      for (let z = Math.floor(iz) - 2; z <= Math.floor(iz) + 2; z++) {
        const position: VoxelCoord = [x, y, z];
        if (
          Math.hypot(x + 0.5 - ix, y + 0.5 - iy, z + 0.5 - iz) <= 2.4 &&
          Math.hypot(x + 0.5, y + 0.5, z + 0.5) <= 12 &&
          distanceToVein(position, VEINS[0]!) < 1.8 &&
          world.getCell(position).occupancy === 0
        )
          inlet.push(position);
      }
  inlet.sort((a, b) => b[1] - a[1]);
  if (inlet.length < 4) throw new Error('Asteroid vein inlet is too small');
  for (const position of inlet.slice(0, 4)) liquid.addLiquid(position, 0.8);

  function step() {
    scheduler.advanceTick();
    scheduler.enqueue(ASTEROID_REGIONS);
    const lease = scheduler.claim();
    if (!lease || !liquid.step(scheduler, lease)) throw new Error('Asteroid liquid step failed');
  }
  function excavate() {
    let removed = 0;
    for (const x of [1, 2, 3])
      for (const y of [0, 1, 2])
        for (const z of [9, 10, 11]) {
          const pos: VoxelCoord = [x, y, z];
          const cell = world.getCell(pos);
          if (cell.occupancy && liquid.getPoreCell(pos).amount === 0) {
            world.removeSolid(pos, cell.occupancy);
            removed++;
          }
        }
    return removed;
  }
  function addWater() {
    let added = 0;
    for (const position of inlet) {
      if (added >= 8) break;
      const capacity = 1 - world.getCell(position).occupancy / 255;
      const amount = Math.min(8 - added, Math.max(0, capacity - liquid.getCell(position).amount));
      if (amount > 0) {
        liquid.addLiquid(position, amount);
        added += amount;
      }
    }
    return added;
  }
  function dispose() {
    liquid.dispose({ discard: true });
    scheduler.dispose();
    world.dispose();
  }
  return { world, scheduler, liquid, step, excavate, addWater, dispose };
}

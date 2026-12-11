import { expect } from 'bun:test';
import {
  buildLiquidMesh,
  createFlatGenerator,
  LiquidSimulation,
  MaterialRegistry,
  VoxelWorld
} from '../src';
import type { LiquidGravity, VoxelCoord } from '../src';

export const materials = new MaterialRegistry([
  {
    id: 1,
    name: 'rock',
    density: 1,
    hardness: 1,
    porosity: 0,
    permeability: 0,
    compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
  }
]);

export function fixture(height: number, gravity: LiquidGravity) {
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height, compactionDepth: 1 }),
    chunkSize: 4,
    maxChunks: 16
  });
  const liquid = new LiquidSimulation(world, { stepSeconds: 0.1, gravity });
  return { world, liquid };
}

export function bounds(
  liquid: LiquidSimulation,
  regions: readonly VoxelCoord[],
  axis: number,
  surfaceSupport = true
) {
  const points: number[] = [];
  for (const region of regions) {
    const mesh = buildLiquidMesh(liquid, region, {
      connectivity: 0,
      surfaceSupport,
      solidMeshOptions: { connectivity: 0 },
      simplifyTolerance: 0
    });
    for (let i = axis; i < mesh.positions.length; i += 3)
      points.push(mesh.positions[i]! + region[axis]! * 4);
  }
  expect(points.length).toBeGreaterThan(0);
  return [Math.min(...points), Math.max(...points)] as const;
}

export function boundaryVertices(
  mesh: ReturnType<typeof buildLiquidMesh>,
  plane: number,
  axis = 0,
  includeNormals = false
): string[] {
  const points = new Set<string>();
  const u = (axis + 1) % 3;
  const v = (axis + 2) % 3;
  for (let i = 0; i < mesh.positions.length; i += 3) {
    if (Math.abs(mesh.positions[i + axis]! - plane) > 1e-5) continue;
    points.add(
      [
        mesh.positions[i + u]!,
        mesh.positions[i + v]!,
        ...(includeNormals ? mesh.normals.subarray(i, i + 3) : [])
      ]
        .map((val) => (Math.abs(val) < 0.000005 ? 0 : val).toFixed(5))
        .join(',')
    );
  }
  return [...points].sort();
}

/** Sorted and deduplicated intersections along one coordinate axis. */
export function rayCrossings(
  mesh: ReturnType<typeof buildLiquidMesh>,
  axis: number,
  uPoint: number,
  vPoint: number
): number[] {
  const uAxis = (axis + 1) % 3,
    vAxis = (axis + 2) % 3;
  const { positions: p, indices } = mesh;
  const hits: number[] = [];
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i]! * 3,
      b = indices[i + 1]! * 3,
      c = indices[i + 2]! * 3;
    const au = p[a + uAxis]!,
      av = p[a + vAxis]!,
      bu = p[b + uAxis]!,
      bv = p[b + vAxis]!,
      cu = p[c + uAxis]!,
      cv = p[c + vAxis]!;
    const determinant = (bv - cv) * (au - cu) + (cu - bu) * (av - cv);
    if (Math.abs(determinant) < 1e-9) continue;
    const u = ((bv - cv) * (uPoint - cu) + (cu - bu) * (vPoint - cv)) / determinant;
    const v = ((cv - av) * (uPoint - cu) + (au - cu) * (vPoint - cv)) / determinant;
    const w = 1 - u - v;
    if (u >= -1e-6 && v >= -1e-6 && w >= -1e-6)
      hits.push(p[a + axis]! * u + p[b + axis]! * v + p[c + axis]! * w);
  }
  hits.sort((a, b) => a - b);
  return hits.filter((height, index) => index === 0 || height - hits[index - 1]! > 1e-4);
}

export function verticalCrossings(
  liquid: LiquidSimulation,
  x: number,
  z: number,
  surfaceThreshold = 0.05,
  options: Parameters<typeof buildLiquidMesh>[2] = { smoothing: 0.5, connectivity: 0.75 }
): number[] {
  const regionX = Math.floor((x - 0.5) / 4),
    regionZ = Math.floor((z - 0.5) / 4);
  return [-1, 0].flatMap((regionY) => {
    const mesh = buildLiquidMesh(liquid, [regionX, regionY, regionZ], {
      ...options,
      surfaceThreshold
    });
    return rayCrossings(mesh, 1, z - regionZ * 4, x - regionX * 4).map(
      (height) => height + regionY * 4
    );
  });
}

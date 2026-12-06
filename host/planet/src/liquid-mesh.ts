import { buildScalarMesh, type PlanetMesh } from './mesh';
import type { LiquidCell } from './liquid-types';
import type { VoxelWorld } from './world';
import type { VoxelCoord } from './types';
import { finite } from './validation';

export type LiquidFlowMode = 'cell' | 'chunk';
export interface LiquidMesh extends PlanetMesh {
  /** UV0.x contains the normalized world-space flow Z component; UV0.y is reserved. */
  readonly uvs: Float32Array;
  /** UV1.xy contains normalized world-space flow X and Y components. */
  readonly uv1: Float32Array;
}
export interface LiquidMeshOptions {
  readonly surfaceThreshold?: number;
  readonly flowMode?: LiquidFlowMode;
  /** Blend neighboring free-liquid amounts for display, from 0 to 1. */
  readonly smoothing?: number;
  /** Give each triangle its own face normal. */
  readonly flatShading?: boolean;
}
/** A renderable liquid volume with a world-space per-cell flow. */
export interface LiquidSurfaceSource {
  readonly world: VoxelWorld;
  readonly maxFlow: number;
  getCell(position: VoxelCoord): LiquidCell;
}

/** Build a liquid isosurface with flow projected onto each surface normal. */
export function buildLiquidMesh(
  liquid: LiquidSurfaceSource,
  coord: VoxelCoord,
  options: LiquidMeshOptions = {}
): LiquidMesh {
  const threshold = options.surfaceThreshold ?? 0.05;
  finite(threshold, 'surfaceThreshold', Number.MIN_VALUE, 1);
  if (threshold === 1) throw new RangeError('surfaceThreshold must be less than 1');
  const mode = options.flowMode ?? 'cell';
  if (mode !== 'cell' && mode !== 'chunk') throw new Error('Invalid liquid flow mode');
  if (options.flatShading !== undefined && typeof options.flatShading !== 'boolean')
    throw new TypeError('Invalid flatShading');
  const smoothing = options.smoothing ?? 0;
  finite(smoothing, 'smoothing', 0, 1);
  const world = liquid.world,
    size = world.chunkSize;
  const offsets: readonly VoxelCoord[] = [
    [-1, 0, 0],
    [1, 0, 0],
    [0, -1, 0],
    [0, 1, 0],
    [0, 0, -1],
    [0, 0, 1]
  ];
  const mesh = buildScalarMesh(
    world,
    coord,
    (position) => {
      const cell = liquid.getCell(position);
      if (!smoothing) return { value: cell.amount, materialId: cell.amount > 0 ? 1 : 0 };
      // A fully solid cell is a barrier, even if liquid is present on both sides.
      if (world.sampleCell(position).occupancy === 255) return { value: 0, materialId: 0 };
      let total = cell.amount * 4;
      for (const [x, y, z] of offsets)
        total += liquid.getCell([position[0] + x, position[1] + y, position[2] + z]).amount;
      const value = cell.amount * (1 - smoothing) + (total / 10) * smoothing;
      return { value, materialId: value > 0 ? 1 : 0 };
    },
    threshold
  );
  if (options.flatShading) {
    for (let i = 0; i < mesh.indices.length; i += 3) {
      const a = mesh.indices[i]! * 3,
        b = mesh.indices[i + 1]! * 3,
        c = mesh.indices[i + 2]! * 3;
      const p = mesh.positions;
      const ux = p[b]! - p[a]!,
        uy = p[b + 1]! - p[a + 1]!,
        uz = p[b + 2]! - p[a + 2]!;
      const vx = p[c]! - p[a]!,
        vy = p[c + 1]! - p[a + 1]!,
        vz = p[c + 2]! - p[a + 2]!;
      const nx = uy * vz - uz * vy,
        ny = uz * vx - ux * vz,
        nz = ux * vy - uy * vx;
      const length = Math.hypot(nx, ny, nz);
      if (length > 0)
        for (const offset of [a, b, c])
          mesh.normals.set([nx / length, ny / length, nz / length], offset);
    }
  }
  const uvs = new Float32Array((mesh.positions.length / 3) * 2),
    uv1 = new Float32Array(uvs.length);
  let average: [number, number, number] = [0, 0, 0];
  if (mode === 'chunk' && mesh.positions.length) {
    let weight = 0;
    for (let z = 0; z < size; z++)
      for (let y = 0; y < size; y++)
        for (let x = 0; x < size; x++) {
          const cell = liquid.getCell([
            coord[0] * size + x,
            coord[1] * size + y,
            coord[2] * size + z
          ]);
          weight += cell.amount;
          for (let axis = 0; axis < 3; axis++) average[axis]! += cell.flow[axis]! * cell.amount;
        }
    if (weight) average = [average[0] / weight, average[1] / weight, average[2] / weight];
  }
  for (let i = 0; i < mesh.positions.length; i += 3) {
    let flow = average;
    if (mode === 'cell') {
      const grid = [0, 1, 2].map(
        (axis) => coord[axis]! * size + mesh.positions[i + axis]! / world.cellSize - 0.5
      );
      const base = grid.map(Math.floor),
        frac = grid.map((value, axis) => value - base[axis]!);
      const sum: [number, number, number] = [0, 0, 0];
      let weight = 0;
      for (let z = 0; z < 2; z++)
        for (let y = 0; y < 2; y++)
          for (let x = 0; x < 2; x++) {
            const cell = liquid.getCell([base[0]! + x, base[1]! + y, base[2]! + z]);
            const w =
              (x ? frac[0]! : 1 - frac[0]!) *
              (y ? frac[1]! : 1 - frac[1]!) *
              (z ? frac[2]! : 1 - frac[2]!) *
              cell.amount;
            weight += w;
            for (let axis = 0; axis < 3; axis++) sum[axis]! += cell.flow[axis]! * w;
          }
      flow = weight ? [sum[0] / weight, sum[1] / weight, sum[2] / weight] : [0, 0, 0];
    }
    const nx = mesh.normals[i]!,
      ny = mesh.normals[i + 1]!,
      nz = mesh.normals[i + 2]!;
    const alongNormal = flow[0] * nx + flow[1] * ny + flow[2] * nz;
    const offset = (i / 3) * 2;
    uv1[offset] = (flow[0] - alongNormal * nx) / liquid.maxFlow;
    uv1[offset + 1] = (flow[1] - alongNormal * ny) / liquid.maxFlow;
    uvs[offset] = (flow[2] - alongNormal * nz) / liquid.maxFlow;
  }
  if (mesh.revision !== world.revision) throw new Error('World changed during liquid meshing');
  return { ...mesh, uvs, uv1 };
}

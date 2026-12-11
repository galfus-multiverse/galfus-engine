import {
  buildScalarMesh,
  DEFAULT_MESH_CONNECTIVITY,
  type PlanetMesh,
  type PlanetMeshOptions,
  type PlanetMeshWorld,
  type ScalarSample
} from './mesh';
import type { LiquidCell, LiquidGravity } from './liquid-types';
import { createLiquidSupport } from './liquid-support';
import { createFilmColumns } from './liquid-film-columns';
import { simplifyLiquidMesh } from './liquid-simplify';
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
  /** Strength of the shared one-cell gap-bridging filter, from 0 to 1. */
  readonly connectivity?: number;
  /** Give each triangle its own face normal. Defaults to true. */
  readonly flatShading?: boolean;
  /** Shape liquid resting on terrain as a shallow layer. Defaults to true when gravity is available. */
  readonly surfaceSupport?: boolean;
  /** Edge simplification tolerance in cells. Defaults to 0.065. Zero disables it. */
  readonly simplifyTolerance?: number;
  /** Terrain meshing filters used when reconstructing contact with the solid. */
  readonly solidMeshOptions?: PlanetMeshOptions;
}
/** A renderable liquid volume with a world-space per-cell flow. */
export interface LiquidSurfaceSource<W extends PlanetMeshWorld = VoxelWorld> {
  readonly world: W;
  readonly maxFlow: number;
  readonly gravity?: LiquidGravity;
  getCell(position: VoxelCoord): LiquidCell;
  /** Optional conservative check used to skip meshing dry regions. */
  hasFreeLiquidInBox?(min: VoxelCoord, max: VoxelCoord, minimumAmount: number): boolean;
  /** Optional conservative revision for free liquid and flow in a chunk. */
  freeSurfaceRevision?(coord: VoxelCoord): number;
  /** @internal Find the bounds and largest amount of any liquid in an inclusive box. */
  scanFreeLiquid?(
    min: VoxelCoord,
    max: VoxelCoord
  ): { min: VoxelCoord; max: VoxelCoord; maxAmount: number } | undefined;
}

export function resolveLiquidMeshOptions(options: LiquidMeshOptions) {
  const {
    surfaceThreshold = 0.05,
    flowMode = 'cell',
    flatShading = true,
    smoothing = 0,
    simplifyTolerance = 0.065,
    connectivity = DEFAULT_MESH_CONNECTIVITY,
    surfaceSupport = true,
    solidMeshOptions: {
      smoothing: solidSmoothing = 0,
      connectivity: solidConnectivity = DEFAULT_MESH_CONNECTIVITY
    } = {}
  } = options;
  finite(surfaceThreshold, 'surfaceThreshold', Number.MIN_VALUE, 1);
  if (surfaceThreshold === 1) throw new RangeError('surfaceThreshold must be less than 1');
  if (flowMode !== 'cell' && flowMode !== 'chunk') throw new Error('Invalid liquid flow mode');
  if (typeof flatShading !== 'boolean') throw new TypeError('Invalid flatShading');
  if (typeof surfaceSupport !== 'boolean') throw new TypeError('Invalid surfaceSupport');
  finite(smoothing, 'smoothing', 0, 1);
  finite(connectivity, 'connectivity', 0, 1);
  finite(simplifyTolerance, 'simplifyTolerance', 0);
  finite(solidSmoothing, 'solidMeshOptions.smoothing', 0, 1);
  finite(solidConnectivity, 'solidMeshOptions.connectivity', 0, 1);
  return {
    surfaceThreshold,
    flowMode,
    flatShading,
    smoothing,
    simplifyTolerance,
    connectivity,
    surfaceSupport,
    solidMeshOptions: { smoothing: solidSmoothing, connectivity: solidConnectivity }
  };
}

export function hasLiquidGravity(gravity: LiquidGravity | undefined): gravity is LiquidGravity {
  return (
    !!gravity &&
    (gravity.type === 'constant' ? gravity.vector.some((n) => n !== 0) : gravity.strength > 0)
  );
}

/** Extract one liquid boundary and project flow onto its final normals. */
export function buildLiquidMesh(
  liquid: LiquidSurfaceSource<PlanetMeshWorld>,
  coord: VoxelCoord,
  options: LiquidMeshOptions = {}
): LiquidMesh {
  const {
    surfaceThreshold: threshold,
    flowMode: mode,
    flatShading,
    smoothing,
    simplifyTolerance,
    connectivity,
    surfaceSupport,
    solidMeshOptions: solidOptions
  } = resolveLiquidMeshOptions(options);
  const world = liquid.world,
    size = world.chunkSize;
  const gravity = liquid.gravity;
  const useSupport = surfaceSupport && hasLiquidGravity(gravity);
  const bulkIso = Math.max(0.36, threshold);
  const joinRadius = 0.12 * smoothing;
  const mergeVolume = (thin: number, bulk: number): number => {
    const volume = threshold + bulk - bulkIso;
    const overlap = joinRadius - Math.abs(volume - thin);
    return Math.max(volume, thin) + (overlap > 0 ? overlap ** 2 / (4 * joinRadius) : 0);
  };
  // Trilinear interpolation reaches half a cell past the discrete filters.
  // The support layer may also use a contact one cell away on any axis.
  const pad = Math.max(useSupport ? 2 : 0, 1 + 2 * (Number(!!smoothing) + Number(!!connectivity)));
  const scanMargin = (pad + 1) >> 1;
  const [chunkX, chunkY, chunkZ] = [coord[0] * size, coord[1] * size, coord[2] * size];
  const high = size + scanMargin;
  const wet = liquid.scanFreeLiquid?.(
    [chunkX - scanMargin, chunkY - scanMargin, chunkZ - scanMargin],
    [chunkX + high, chunkY + high, chunkZ + high]
  );
  // Without a contact, the supported field can round the union by at most
  // one quarter of its blend radius. This test cannot skip a crossing.
  if (
    liquid.scanFreeLiquid &&
    (!wet || wet.maxAmount < threshold - (useSupport ? joinRadius / 4 : 0))
  ) {
    const empty = new Float32Array();
    return {
      positions: empty,
      normals: empty,
      colors: empty,
      indices: new Uint32Array(),
      uvs: empty,
      uv1: empty,
      revision: world.revision
    };
  }
  const lowerBound = (cell: number, chunk: number) => Math.max(-1, (cell - chunk) * 2 - pad);
  const upperBound = (cell: number, chunk: number) =>
    Math.min(size * 2 + 1, (cell - chunk) * 2 + pad);
  const bounds = wet && {
    min: [
      lowerBound(wet.min[0], chunkX),
      lowerBound(wet.min[1], chunkY),
      lowerBound(wet.min[2], chunkZ)
    ] as const,
    max: [
      upperBound(wet.max[0], chunkX),
      upperBound(wet.max[1], chunkY),
      upperBound(wet.max[2], chunkZ)
    ] as const,
    outsideValue: useSupport ? mergeVolume(0, 0) : 0
  };
  // Cache the fixed input snapshot once: density filtering and each surface vertex
  // otherwise perform repeated coordinate validation and chunk lookups.
  const margin =
    (connectivity ? 3 : 2) +
    (useSupport ? 3 + Number(!!solidOptions.smoothing) + Number(!!solidOptions.connectivity) : 0);
  const side = size + 2 * margin + 1;
  const ox = chunkX - margin,
    oy = chunkY - margin,
    oz = chunkZ - margin;
  const inHalo = (x: number, y: number, z: number) =>
    x >= ox && y >= oy && z >= oz && x - ox < side && y - oy < side && z - oz < side;
  const distant = new Map<string, LiquidCell>();
  const distantCell = (position: VoxelCoord): LiquidCell => {
    const key = position.join(',');
    let cell = distant.get(key);
    if (!cell) {
      cell = liquid.getCell(position);
      distant.set(key, cell);
    }
    return cell;
  };
  let values: Float64Array | undefined, loaded: Uint8Array | undefined;
  const localSample = (x: number, y: number, z: number): number => {
    const index = x - ox + side * (y - oy + side * (z - oz));
    if (!values || !loaded) {
      values = new Float64Array(side ** 3 * 4);
      loaded = new Uint8Array(side ** 3);
    }
    if (!loaded[index]) {
      const cell = liquid.getCell([x, y, z]);
      const offset = index * 4;
      values[offset] = cell.amount;
      values[offset + 1] = cell.flow[0];
      values[offset + 2] = cell.flow[1];
      values[offset + 3] = cell.flow[2];
      loaded[index] = 1;
    }
    return index * 4;
  };
  const sample = (x: number, y: number, z: number): number => {
    if (!inHalo(x, y, z)) throw new RangeError('Liquid mesh sample exceeds its halo');
    return localSample(x, y, z);
  };
  const amountAt = (x: number, y: number, z: number) => {
    if (!inHalo(x, y, z)) return distantCell([x, y, z]).amount;
    const index = localSample(x, y, z);
    return values![index]!;
  };
  const support = useSupport
    ? createLiquidSupport(world, gravity, threshold, coord, margin, amountAt, solidOptions)
    : undefined;
  const blocksCell =
    support?.blocksCell ??
    ((x: number, y: number, z: number) => world.sampleCell([x, y, z]).occupancy === 255);
  const isAttached = support
    ? createFilmColumns(
        threshold,
        (position) => amountAt(...position),
        support.contactAt,
        support.contactNormal,
        support.coversCell
      )
    : undefined;
  let attachment: Uint8Array | undefined;
  const fieldAmount = (x: number, y: number, z: number): number => {
    const offset = sample(x, y, z);
    const amount = values![offset]!;
    if (!isAttached || amount < threshold) return amount;
    // The smoothing taps repeatedly ask whether the same wet cell belongs
    // to a film. Its answer is stable throughout a mesh build.
    attachment ??= new Uint8Array(side ** 3);
    const i = offset / 4;
    const state = attachment[i] || (attachment[i] = isAttached([x, y, z]) ? 2 : 1);
    return state === 2 ? 0 : amount;
  };
  const offsets: readonly VoxelCoord[] = [
    [-1, 0, 0],
    [1, 0, 0],
    [0, -1, 0],
    [0, 1, 0],
    [0, 0, -1],
    [0, 0, 1]
  ];
  const bulkCache = new Map<number, number>();
  // Dense liquid spans the vein. Smaller amounts at a contact are shaped
  // by the support field, which preserves thin wet paths.
  const bulkAmounts = new Map<number, number>();
  const bulkAmount = (x: number, y: number, z: number) => {
    const index = sample(x, y, z);
    const cached = bulkAmounts.get(index);
    if (cached !== undefined) return cached;
    let amount = values![index]!;
    if (blocksCell(x, y, z)) amount = 0;
    if (support && amount >= threshold) {
      const contact = support.contactAt([x, y, z]);
      if (contact) {
        // An axial contact already defines the height of a single layer.
        // At an oblique contact, blend back into the bulk field so changes
        // in the dominant contact axis do not cut steps into the surface.
        const { axis, up } = contact;
        if (
          amountAt(
            x + (axis === 0 ? up : 0),
            y + (axis === 1 ? up : 0),
            z + (axis === 2 ? up : 0)
          ) < threshold
        )
          amount *= Math.min(1, 8 * (1 - Math.abs(support.contactNormal(contact)[axis]!)));
      }
    }
    bulkAmounts.set(index, amount);
    return amount;
  };
  const bulkSample = (x: number, y: number, z: number) => {
    const index = sample(x, y, z);
    const existing = bulkCache.get(index);
    if (existing !== undefined) return existing;
    const center = bulkAmount(x, y, z);
    let value = center;
    if (smoothing && !blocksCell(x, y, z)) {
      const neighbors = offsets.reduce(
        (sum, [dx, dy, dz]) => sum + bulkAmount(x + dx, y + dy, z + dz),
        0
      );
      value = (1 - smoothing) * center + (smoothing * (4 * center + neighbors)) / 10;
    }
    bulkCache.set(index, value);
    return value;
  };
  const volumeField = support
    ? (position: VoxelCoord, original: ScalarSample, fieldAt: (position: VoxelCoord) => number) => {
        const thin = support.refine(position, original, fieldAt);
        const [x, y, z] = position;
        const bx = Math.floor(x),
          by = Math.floor(y),
          bz = Math.floor(z);
        const fx = x - bx,
          fy = y - by,
          fz = z - bz;
        let bulk = 0;
        for (let dz = 0; dz <= (fz ? 1 : 0); dz++)
          for (let dy = 0; dy <= (fy ? 1 : 0); dy++)
            for (let dx = 0; dx <= (fx ? 1 : 0); dx++)
              bulk +=
                bulkSample(bx + dx, by + dy, bz + dz) *
                (dx ? fx : 1 - fx) *
                (dy ? fy : 1 - fy) *
                (dz ? fz : 1 - fz);
        // Both values are signed relative to the same iso. Union them on
        // the sampling grid. Round the join between the two fields over a
        // small interval where it reaches the surface.
        const value = mergeVolume(thin.value, bulk);
        return value === thin.value ? thin : { value, materialId: 1 };
      }
    : undefined;
  let mesh = buildScalarMesh(
    world,
    coord,
    ([x, y, z]) => {
      // Solid barriers are meaningful for smoothing or gap bridging.
      if ((smoothing || connectivity || support) && blocksCell(x, y, z))
        return { value: 0, materialId: 0, blocked: true };
      const amount = fieldAmount(x, y, z);
      if (!smoothing) return { value: amount, materialId: amount > 0 ? 1 : 0 };
      let total = amount * 4;
      for (const [dx, dy, dz] of offsets) total += fieldAmount(x + dx, y + dy, z + dz);
      const value = amount * (1 - smoothing) + (total / 10) * smoothing;
      return { value, materialId: value > 0 ? 1 : 0 };
    },
    threshold,
    undefined,
    connectivity,
    volumeField,
    support?.surfaceClearance,
    bounds
  );
  if (simplifyTolerance && mesh.indices.length)
    mesh = simplifyLiquidMesh(
      mesh,
      world.cellSize,
      size,
      simplifyTolerance,
      support?.surfaceClearance
    );
  if (flatShading) {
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
          const offset = sample(coord[0] * size + x, coord[1] * size + y, coord[2] * size + z);
          const amount = values![offset]!;
          weight += amount;
          for (let axis = 0; axis < 3; axis++)
            average[axis]! += values![offset + 1 + axis]! * amount;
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
            const position: VoxelCoord = [base[0]! + x, base[1]! + y, base[2]! + z];
            const factor =
              (x ? frac[0]! : 1 - frac[0]!) *
              (y ? frac[1]! : 1 - frac[1]!) *
              (z ? frac[2]! : 1 - frac[2]!);
            if (!factor) continue;
            const offset = sample(...position);
            const w = factor * values![offset]!;
            weight += w;
            for (let axis = 0; axis < 3; axis++) sum[axis]! += values![offset + 1 + axis]! * w;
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

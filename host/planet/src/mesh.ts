import type { VoxelCoord } from './types';
import { VoxelWorld } from './world';

/** Default intensity for the shared one-cell gap filter. */
export const DEFAULT_MESH_CONNECTIVITY = 0.85;

export interface PlanetMesh {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly colors: Float32Array;
  readonly indices: Uint32Array;
  /** World revision at the time the mesh was generated. */
  readonly revision: number;
}

export type MaterialColor = (materialId: number) => readonly [number, number, number, number];
export interface PlanetMeshOptions {
  /** Optional density filter strength from 0 to 1; does not mutate voxel state. */
  readonly smoothing?: number;
  /** Strength of the shared one-cell gap-bridging filter, from 0 to 1. */
  readonly connectivity?: number;
}
export interface ScalarSample {
  readonly value: number;
  readonly materialId: number;
  /** A blocked sample cannot be filled or used to bridge a gap. */
  readonly blocked?: boolean;
}
type Vec = [number, number, number];
type Point = { position: Vec; normal: Vec; materialId: number; clearance?: number };
const corners: Vec[] = [
  [0, 0, 0],
  [1, 0, 0],
  [1, 1, 0],
  [0, 1, 0],
  [0, 0, 1],
  [1, 0, 1],
  [1, 1, 1],
  [0, 1, 1]
];
const tetrahedra = [
  [0, 5, 1, 6],
  [0, 1, 2, 6],
  [0, 2, 3, 6],
  [0, 3, 7, 6],
  [0, 7, 4, 6],
  [0, 4, 5, 6]
];
const edges = [
  [0, 1],
  [0, 2],
  [0, 3],
  [1, 2],
  [1, 3],
  [2, 3]
];
const cross = (a: Vec, b: Vec): Vec => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0]
];
const subtract = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
function normalize(v: Vec, fallback: Vec): Vec {
  const length = Math.hypot(...v);
  return length > 1e-12 ? [v[0] / length, v[1] / length, v[2] / length] : fallback;
}

/** Reconstruct a chunk surface with consistent tetrahedral subdivision and a two-cell sampling halo. */
export function buildPlanetMesh(
  world: VoxelWorld,
  coord: VoxelCoord,
  color: MaterialColor = () => [1, 1, 1, 1],
  options: PlanetMeshOptions = {}
): PlanetMesh {
  const smoothing = options.smoothing ?? 0;
  if (!Number.isFinite(smoothing) || smoothing < 0 || smoothing > 1)
    throw new RangeError('Mesh smoothing must be between 0 and 1');
  const offsets: readonly VoxelCoord[] = [
    [-1, 0, 0],
    [1, 0, 0],
    [0, -1, 0],
    [0, 1, 0],
    [0, 0, -1],
    [0, 0, 1]
  ];
  return buildScalarMesh(
    world,
    coord,
    (position) => {
      const cell = world.sampleCell(position);
      if (!smoothing) return { value: cell.occupancy, materialId: cell.materialId };
      let weighted = cell.occupancy * 4;
      let materialId = cell.materialId;
      for (const [x, y, z] of offsets) {
        const neighbor = world.sampleCell([position[0] + x, position[1] + y, position[2] + z]);
        weighted += neighbor.occupancy;
        if (!materialId && neighbor.occupancy) materialId = neighbor.materialId;
      }
      return { value: cell.occupancy * (1 - smoothing) + (weighted / 10) * smoothing, materialId };
    },
    127.5,
    color,
    options.connectivity ?? DEFAULT_MESH_CONNECTIVITY
  );
}

/** @internal Build a cell-centered scalar field using a shared chunk and halo convention. */
export function buildScalarMesh(
  world: VoxelWorld,
  coord: VoxelCoord,
  field: (position: VoxelCoord) => ScalarSample,
  iso: number,
  color: MaterialColor = () => [1, 1, 1, 1],
  connectivity = DEFAULT_MESH_CONNECTIVITY,
  refine?: (
    position: VoxelCoord,
    sample: ScalarSample,
    fieldAt: (position: VoxelCoord) => number
  ) => ScalarSample,
  surfaceClearance?: (position: VoxelCoord) => number
): PlanetMesh {
  if (!Number.isFinite(connectivity) || connectivity < 0 || connectivity > 1)
    throw new RangeError('Mesh connectivity must be between 0 and 1');
  const revision = world.revision;
  const subdivisions = 2;
  const chunkSize = world.chunkSize;
  const size = chunkSize * subdivisions;
  if (
    coord.length !== 3 ||
    coord.some(
      (n) =>
        !Number.isSafeInteger(n) ||
        !Number.isSafeInteger(n * chunkSize - 3) ||
        !Number.isSafeInteger(n * chunkSize + chunkSize + 3)
    )
  )
    throw new RangeError('Invalid chunk coordinate or halo');
  const side = size + 3;
  if (side ** 3 > 4_194_304) throw new RangeError('Mesh sample limit exceeded; reduce chunk size');
  const samples: ScalarSample[] = new Array(side ** 3);
  const lookup = (x: number, y: number, z: number) => x + 1 + side * (y + 1 + side * (z + 1));
  const margin = connectivity ? 2 : 1;
  const baseSide = chunkSize + 2 * margin + 1;
  const baseSamples: (ScalarSample | undefined)[] = new Array(baseSide ** 3);
  const connectedSamples: (ScalarSample | undefined)[] | undefined = connectivity
    ? new Array(baseSide ** 3)
    : undefined;
  const rawSample = (x: number, y: number, z: number): ScalarSample => {
    const index = x + margin + baseSide * (y + margin + baseSide * (z + margin));
    let result = baseSamples[index];
    if (!result) {
      result = field([
        coord[0] * chunkSize + x,
        coord[1] * chunkSize + y,
        coord[2] * chunkSize + z
      ]);
      baseSamples[index] = result;
    }
    return result;
  };
  // Fill only one-cell axial gaps bounded by occupied samples. Keep material
  // selection deterministic and never use blocked samples as bridges.
  const sampleField = (x: number, y: number, z: number): ScalarSample => {
    const center = rawSample(x, y, z);
    if (!connectedSamples || center.blocked || center.value >= iso) return center;
    const index = x + margin + baseSide * (y + margin + baseSide * (z + margin));
    const cached = connectedSamples[index];
    if (cached) return cached;
    let best = center.value,
      materialId = center.materialId;
    for (const [dx, dy, dz] of [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1]
    ] as const) {
      const a = rawSample(x - dx, y - dy, z - dz);
      const b = rawSample(x + dx, y + dy, z + dz);
      if (a.blocked || b.blocked) continue;
      const value = Math.min(a.value, b.value);
      if (value > best) {
        best = value;
        materialId = (a.value <= b.value ? a : b).materialId;
      }
    }
    const result =
      best > center.value
        ? { value: center.value + (best - center.value) * connectivity, materialId }
        : center;
    connectedSamples[index] = result;
    return result;
  };
  const interpolateField = ([x, y, z]: VoxelCoord): number => {
    const px = x - coord[0] * chunkSize,
      py = y - coord[1] * chunkSize,
      pz = z - coord[2] * chunkSize;
    const bx = Math.floor(px),
      by = Math.floor(py),
      bz = Math.floor(pz);
    const fx = px - bx,
      fy = py - by,
      fz = pz - bz;
    let value = 0;
    for (let dz = 0; dz <= (fz ? 1 : 0); dz++)
      for (let dy = 0; dy <= (fy ? 1 : 0); dy++)
        for (let dx = 0; dx <= (fx ? 1 : 0); dx++)
          value +=
            sampleField(bx + dx, by + dy, bz + dz).value *
            (dx ? fx : 1 - fx) *
            (dy ? fy : 1 - fy) *
            (dz ? fz : 1 - fz);
    return value;
  };
  for (let z = -1; z <= size + 1; z++)
    for (let y = -1; y <= size + 1; y++)
      for (let x = -1; x <= size + 1; x++) {
        const px = x / subdivisions,
          py = y / subdivisions,
          pz = z / subdivisions;
        const bx = Math.floor(px),
          by = Math.floor(py),
          bz = Math.floor(pz);
        const fx = px - bx,
          fy = py - by,
          fz = pz - bz;
        let value = 0,
          materialId = 0,
          best = -Infinity;
        for (let dz = 0; dz < 2; dz++)
          for (let dy = 0; dy < 2; dy++)
            for (let dx = 0; dx < 2; dx++) {
              const weight = (dx ? fx : 1 - fx) * (dy ? fy : 1 - fy) * (dz ? fz : 1 - fz);
              if (!weight) continue;
              const point = sampleField(bx + dx, by + dy, bz + dz);
              value += point.value * weight;
              const score = point.value * weight;
              if (point.materialId && score > best) {
                best = score;
                materialId = point.materialId;
              }
            }
        const point = { value, materialId };
        samples[lookup(x, y, z)] = refine
          ? refine(
              [coord[0] * chunkSize + px, coord[1] * chunkSize + py, coord[2] * chunkSize + pz],
              point,
              interpolateField
            )
          : point;
      }
  const sample = (p: Vec) => samples[lookup(...p)]!;
  const gradient = ([x, y, z]: Vec): Vec => [
    sample([x - 1, y, z]).value - sample([x + 1, y, z]).value,
    sample([x, y - 1, z]).value - sample([x, y + 1, z]).value,
    sample([x, y, z - 1]).value - sample([x, y, z + 1]).value
  ];
  const positions: number[] = [],
    normals: number[] = [],
    colors: number[] = [],
    indices: number[] = [];
  const emitFace = (a: Point, b: Point, c: Point, outward: Vec) => {
    const face = cross(subtract(b.position, a.position), subtract(c.position, a.position));
    if (dot(face, face) < 1e-20) return;
    if (dot(face, outward) < 0) [b, c] = [c, b];
    for (const point of [a, b, c]) {
      indices.push(positions.length / 3);
      positions.push(...point.position);
      normals.push(...point.normal);
      const rgba = color(point.materialId);
      if (rgba.length !== 4 || !rgba.every(Number.isFinite))
        throw new Error('Material color must contain four finite values');
      colors.push(...rgba);
    }
  };
  const emit = (a: Point, b: Point, c: Point, outward: Vec) => {
    if (!surfaceClearance) {
      emitFace(a, b, c, outward);
      return;
    }
    const points = [a, b, c],
      values = points.map((point) => point.clearance!);
    // A liquid face that coincides with the solid only contributes depth
    // fighting. Keep triangles that extend out of the solid.
    if (values.every((value) => Math.abs(value) <= 1e-10)) return;
    if (values.every((value) => value >= 0)) {
      emitFace(a, b, c, outward);
      return;
    }
    if (values.every((value) => value < 0)) return;
    const clipped: Point[] = [];
    for (let i = 0; i < 3; i++) {
      const from = points[i]!,
        to = points[(i + 1) % 3]!;
      const va = values[i]!,
        vb = values[(i + 1) % 3]!;
      if (va >= 0 !== vb >= 0) {
        const t = va / (va - vb);
        clipped.push({
          position: [0, 1, 2].map(
            (axis) => from.position[axis]! + t * (to.position[axis]! - from.position[axis]!)
          ) as Vec,
          normal: normalize(
            [0, 1, 2].map(
              (axis) => from.normal[axis]! + t * (to.normal[axis]! - from.normal[axis]!)
            ) as Vec,
            from.normal
          ),
          materialId: (va >= 0 ? from : to).materialId
        });
      }
      if (vb >= 0) clipped.push(to);
    }
    if (clipped.length >= 3) emitFace(clipped[0]!, clipped[1]!, clipped[2]!, outward);
    if (clipped.length === 4) emitFace(clipped[0]!, clipped[2]!, clipped[3]!, outward);
  };
  const offsets = [
    0,
    1,
    side + 1,
    side,
    side * side,
    side * side + 1,
    side * side + side + 1,
    side * side + side
  ];
  for (let z = 0; z < size; z++)
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const start = lookup(x, y, z),
          inside = samples[start]!.value >= iso;
        let crossing = false;
        for (let i = 1; i < offsets.length; i++)
          if (samples[start + offsets[i]!]!.value >= iso !== inside) {
            crossing = true;
            break;
          }
        if (!crossing) continue;
        const ps = corners.map(([dx, dy, dz]): Vec => [x + dx, y + dy, z + dz]);
        const values = offsets.map((offset) => samples[start + offset]!.value);
        // Interpolate clearance on the same tetrahedra used by the solid mesh.
        const clearances = surfaceClearance
          ? ps.map((p) =>
              surfaceClearance(p.map((v) => (v / subdivisions + 0.5) * world.cellSize) as Vec)
            )
          : undefined;
        for (const tet of tetrahedra) {
          const polygon: Point[] = [];
          let outward: Vec | undefined;
          for (const [ea, eb] of edges) {
            const a = tet[ea!]!,
              b = tet[eb!]!,
              va = values[a]!,
              vb = values[b]!;
            if (va >= iso === vb >= iso) continue;
            const pa = ps[a]!,
              pb = ps[b]!;
            const t = (iso - va) / (vb - va);
            const ga = gradient(pa),
              gb = gradient(pb);
            const fallback = normalize(va > vb ? subtract(pb, pa) : subtract(pa, pb), [0, 1, 0]);
            // Shading normals can point sideways at sharp transitions. The
            // crossing direction provides the winding for the whole polygon.
            outward ??= fallback;
            const normal = normalize(
              [
                ga[0] + t * (gb[0] - ga[0]),
                ga[1] + t * (gb[1] - ga[1]),
                ga[2] + t * (gb[2] - ga[2])
              ],
              fallback
            );
            polygon.push({
              position: [
                ((pa[0] + t * (pb[0] - pa[0])) / subdivisions + 0.5) * world.cellSize,
                ((pa[1] + t * (pb[1] - pa[1])) / subdivisions + 0.5) * world.cellSize,
                ((pa[2] + t * (pb[2] - pa[2])) / subdivisions + 0.5) * world.cellSize
              ],
              normal,
              clearance: clearances && clearances[a]! + t * (clearances[b]! - clearances[a]!),
              materialId: sample(va >= iso ? pa : pb).materialId
            });
          }
          if (polygon.length < 3) continue;
          if (polygon.length === 4) {
            const center: Vec = [0, 0, 0];
            for (const p of polygon) for (let i = 0; i < 3; i++) center[i]! += p.position[i]! / 4;
            const axis = normalize(subtract(polygon[0]!.position, center), [1, 0, 0]);
            const normal = normalize(
              cross(subtract(polygon[1]!.position, center), axis),
              [0, 1, 0]
            );
            const perpendicular = cross(normal, axis);
            polygon.sort(
              (a, b) =>
                Math.atan2(
                  dot(subtract(a.position, center), perpendicular),
                  dot(subtract(a.position, center), axis)
                ) -
                Math.atan2(
                  dot(subtract(b.position, center), perpendicular),
                  dot(subtract(b.position, center), axis)
                )
            );
          }
          emit(polygon[0]!, polygon[1]!, polygon[2]!, outward!);
          if (polygon.length === 4) emit(polygon[0]!, polygon[2]!, polygon[3]!, outward!);
        }
      }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    colors: new Float32Array(colors),
    indices: new Uint32Array(indices),
    revision
  };
}

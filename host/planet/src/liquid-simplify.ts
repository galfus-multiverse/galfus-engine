import type { PlanetMesh } from './mesh';
import type { VoxelCoord } from './types';

type Vec = [number, number, number];
type Face = [number, number, number];
type Vertex = {
  position: Vec;
  source: number;
  quadric: Float64Array;
  weight: number;
  seam: number;
  locked: boolean;
  faces: Set<number>;
};

const cross = ([x, y, z]: Vec, [a, b, c]: Vec): Vec => [
  y * c - z * b,
  z * a - x * c,
  x * b - y * a
];
const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const midpoint = (a: Vec, b: Vec): Vec => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
const areaNormal = (a: Vec, b: Vec, c: Vec): Vec => cross(sub(b, a), sub(c, a));
const edgeKey = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);
const edgesOf = ([a, b, c]: Face): [number, number][] => [
  [a, b],
  [b, c],
  [c, a]
];

function error(a: Vertex, b: Vertex, [x, y, z]: Vec): number {
  const q = a.quadric,
    r = b.quadric;
  // Evaluate the upper triangle of the symmetric matrix. Its mixed terms
  // appear twice in the quadratic form.
  return (
    (q[0]! + r[0]!) * x * x +
    (q[4]! + r[4]!) * y * y +
    (q[7]! + r[7]!) * z * z +
    q[9]! +
    r[9]! +
    2 *
      ((q[1]! + r[1]!) * x * y +
        (q[2]! + r[2]!) * x * z +
        (q[3]! + r[3]!) * x +
        (q[5]! + r[5]!) * y * z +
        (q[6]! + r[6]!) * y +
        (q[8]! + r[8]!) * z)
  );
}

// Find the least quadric error on the edge, so the replacement stays in
// the local neighbourhood even when the quadric is singular.
function collapsePosition(a: Vertex, b: Vertex) {
  const start = error(a, b, a.position);
  if (a.locked) return { point: a.position, cost: Math.max(0, start) };
  const end = error(a, b, b.position);
  const middle = midpoint(a.position, b.position);
  const curvature = 2 * (start + end - 2 * error(a, b, middle));
  const t =
    curvature > 1e-14 ? Math.min(1, Math.max(0, (curvature + start - end) / (2 * curvature))) : 0.5;
  const point = a.position.map((v, i) => v + t * (b.position[i]! - v)) as Vec;
  return { point, cost: Math.max(0, error(a, b, point)) };
}

/** Weld positions and collapse short edges with a bounded quadric error. */
export function simplifyLiquidMesh(
  mesh: PlanetMesh,
  cellSize: number,
  chunkSize: number,
  tolerance: number,
  clearance?: (position: VoxelCoord) => number
): PlanetMesh {
  const vertices: Vertex[] = [];
  const byPosition = new Map<string, number>();
  const oldToWelded = new Uint32Array(mesh.positions.length / 3);
  const weld = cellSize * 1e-6;
  const low = Math.fround(cellSize * 0.5),
    high = Math.fround((chunkSize + 0.5) * cellSize);
  const seamPlanes = (position: Vec) => {
    let mask = 0;
    for (let axis = 0; axis < 3; axis++) {
      if (Math.abs(position[axis]! - low) <= weld) mask |= 1 << (2 * axis);
      if (Math.abs(position[axis]! - high) <= weld) mask |= 2 << (2 * axis);
    }
    return mask;
  };
  for (let i = 0; i < oldToWelded.length; i++) {
    const position = [...mesh.positions.subarray(i * 3, i * 3 + 3)] as Vec;
    const key = position.map((v) => Math.round(v / weld)).join(',');
    let id = byPosition.get(key);
    if (id === undefined) {
      id = vertices.length;
      byPosition.set(key, id);
      const seam = seamPlanes(position);
      vertices.push({
        position,
        source: i,
        quadric: new Float64Array(10),
        weight: 0,
        faces: new Set(),
        seam,
        locked: seam !== 0
      });
    }
    oldToWelded[i] = id;
  }

  const faces: (Face | null)[] = [];
  const unique = new Set<string>();
  const topology = new Map<string, { a: number; b: number; count: number }>();
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const face: Face = [0, 1, 2].map((j) => oldToWelded[mesh.indices[i + j]!]!) as Face;
    if (new Set(face).size < 3) continue;
    const key = [...face].sort((a, b) => a - b).join(',');
    if (unique.has(key)) continue;
    const [a, b, c] = face.map((id) => vertices[id]!) as [Vertex, Vertex, Vertex];
    const n = areaNormal(a.position, b.position, c.position);
    const area = Math.hypot(...n);
    if (area <= weld ** 2) continue;
    unique.add(key);
    const normal = n.map((v) => v / area) as Vec;
    const [x, y, z] = normal;
    const d = -dot(normal, a.position);
    const plane = [x * x, x * y, x * z, x * d, y * y, y * z, y * d, z * z, z * d, d * d];
    for (const vertex of [a, b, c]) {
      vertex.faces.add(faces.length);
      vertex.weight += area;
      for (let j = 0; j < plane.length; j++)
        vertex.quadric[j] = vertex.quadric[j]! + plane[j]! * area;
    }
    faces.push(face);
    for (const [u, v] of edgesOf(face)) {
      const edge = edgeKey(u, v);
      const entry = topology.get(edge);
      if (entry) entry.count++;
      else topology.set(edge, { a: u, b: v, count: 1 });
    }
  }
  // Contacts with the rock and chunk cuts are open edges. Keep their exact
  // positions and segmentation across independently rebuilt regions.
  for (const { a, b, count } of topology.values())
    if (count !== 2) vertices[a]!.locked = vertices[b]!.locked = true;

  const maxError = (tolerance * cellSize) ** 2;
  const maxLength = (0.6 * cellSize) ** 2;
  const affected = (a: Vertex, b: Vertex) => new Set([...a.faces, ...b.faces]);
  const outside = (p: Vec) => !clearance || clearance(p) >= -1e-6;
  function canMoveFace(face: Face, moving: number, point: Vec, checked: Set<number>) {
    const old = face.map((v) => vertices[v]!.position) as [Vec, Vec, Vec];
    const next = [...old] as [Vec, Vec, Vec];
    next[moving] = point;
    const before = areaNormal(...old),
      after = areaNormal(...next);
    const alignment = dot(before, after);
    if (alignment <= 0 || alignment ** 2 <= 0.15 ** 2 * dot(before, before) * dot(after, after))
      return false;
    if (clearance) {
      for (let j = 0; j < 3; j++) {
        const id = face[j]!;
        if (j === moving || checked.has(id)) continue;
        checked.add(id);
        const neighbor = old[j]!;
        if (!outside(midpoint(neighbor, point)) && outside(midpoint(neighbor, old[moving]!)))
          return false;
      }
    }
    return true;
  }
  function canCollapse(keep: number, drop: number, point: Vec, incident: Set<number>): boolean {
    const a = vertices[keep]!,
      b = vertices[drop]!;
    let sharedFaces = 0;
    const aNeighbors = new Set<number>(),
      bNeighbors = new Set<number>();
    for (const f of a.faces) for (const v of faces[f]!) aNeighbors.add(v);
    for (const f of b.faces) {
      if (a.faces.has(f)) sharedFaces++;
      for (const v of faces[f]!) bNeighbors.add(v);
    }
    let common = 0;
    for (const v of aNeighbors) if (v !== keep && v !== drop && bNeighbors.has(v)) common++;
    if (sharedFaces !== 2 || common !== 2) return false;

    if (!outside(point)) return false;
    const replacement = new Set<string>();
    const checkedKeep = new Set<number>(),
      checkedDrop = new Set<number>();
    for (const f of incident) {
      const face = faces[f]!;
      const hasKeep = face.includes(keep);
      if (hasKeep && face.includes(drop)) continue;
      // Collapsing an interior vertex into a locked vertex can still create
      // a new edge in the shared plane. Leave that face's seam intact.
      if (!hasKeep && a.seam && face.some((v) => v !== drop && vertices[v]!.seam & a.seam))
        return false;
      const ids = face.map((v) => (v === drop ? keep : v));
      const key = ids.sort((u, v) => u - v).join(',');
      if (replacement.has(key)) return false;
      replacement.add(key);
      if (
        !canMoveFace(
          face,
          face.indexOf(hasKeep ? keep : drop),
          point,
          hasKeep ? checkedKeep : checkedDrop
        )
      )
        return false;
    }
    return true;
  }

  // Independent collapses in each pass avoid changing another candidate's
  // neighbourhood after sorting. The accumulated quadrics bound drift.
  for (let pass = 0; pass < 4; pass++) {
    const candidates: { keep: number; drop: number; point: Vec; cost: number; length: number }[] =
      [];
    const visited = new Set<string>();
    for (const face of faces)
      if (face) {
        for (const [u, v] of edgesOf(face)) {
          const key = edgeKey(u, v);
          if (visited.has(key)) continue;
          visited.add(key);
          const keep = vertices[v]!.locked || (!vertices[u]!.locked && v < u) ? v : u;
          const drop = u === keep ? v : u;
          const a = vertices[keep]!,
            b = vertices[drop]!;
          if (b.locked) continue;
          const d = sub(a.position, b.position);
          const length = dot(d, d);
          if (length > maxLength) continue;
          const { point, cost } = collapsePosition(a, b);
          const meanError = cost / (a.weight + b.weight);
          if (meanError <= maxError)
            candidates.push({ keep, drop, point, cost: meanError, length });
        }
      }
    candidates.sort(
      (a, b) => a.cost - b.cost || a.length - b.length || a.keep - b.keep || a.drop - b.drop
    );
    const touched = new Set<number>();
    for (const { keep, drop, point } of candidates) {
      if (touched.has(keep) || touched.has(drop)) continue;
      const a = vertices[keep]!,
        b = vertices[drop]!;
      const incident = affected(a, b);
      if (!canCollapse(keep, drop, point, incident)) continue;
      for (const f of incident) {
        const face = faces[f]!;
        for (const v of face) {
          touched.add(v);
          vertices[v]!.faces.delete(f);
        }
        if (face.includes(keep) && face.includes(drop)) faces[f] = null;
        else {
          const next = face.map((v) => (v === drop ? keep : v)) as Face;
          for (const v of next) vertices[v]!.faces.add(f);
          faces[f] = next;
        }
      }
      a.position = point;
      a.weight += b.weight;
      for (let i = 0; i < 10; i++) a.quadric[i] = a.quadric[i]! + b.quadric[i]!;
    }
    if (!touched.size) break;
  }

  // Relax the welded surface while keeping the cuts fixed. The second pass
  // offsets the general contraction of the first (Taubin smoothing).
  const movementLimit = Math.min(0.24, 3 * tolerance) * cellSize;
  for (const step of [0.55, -0.57]) {
    const proposals = vertices.map((vertex, id) => {
      if (vertex.locked || !vertex.faces.size) return undefined;
      const neighbors = new Set<number>();
      for (const face of vertex.faces) for (const v of faces[face]!) if (v !== id) neighbors.add(v);
      const sum: Vec = [0, 0, 0];
      for (const v of neighbors) {
        const position = vertices[v]!.position;
        for (let axis = 0; axis < 3; axis++) sum[axis]! += position[axis]! - vertex.position[axis]!;
      }
      const distance = Math.hypot(...sum) / neighbors.size;
      if (distance <= weld) return undefined;
      const scale = Math.sign(step) * Math.min(Math.abs(step), movementLimit / distance);
      return vertex.position.map((v, axis) => v + (scale * sum[axis]!) / neighbors.size) as Vec;
    });
    for (let id = 0; id < vertices.length; id++) {
      const point = proposals[id],
        vertex = vertices[id]!;
      if (
        !point ||
        point.some((value) => value <= low + weld || value >= high - weld) ||
        !outside(point)
      )
        continue;
      const checked = new Set<number>();
      if (
        [...vertex.faces].every((f) =>
          canMoveFace(faces[f]!, faces[f]!.indexOf(id), point, checked)
        )
      )
        vertex.position = point;
    }
  }

  const positions: number[] = [],
    normals: number[] = [],
    colors: number[] = [];
  for (const face of faces)
    if (face) {
      for (const id of face) {
        const { position, source } = vertices[id]!;
        positions.push(...position);
        normals.push(...mesh.normals.subarray(source * 3, source * 3 + 3));
        colors.push(...mesh.colors.subarray(source * 4, source * 4 + 4));
      }
    }
  return {
    ...mesh,
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    colors: new Float32Array(colors),
    indices: Uint32Array.from({ length: positions.length / 3 }, (_, index) => index)
  };
}

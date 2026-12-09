import type { LiquidGravity } from './liquid-types';
import type { PlanetMeshOptions, ScalarSample } from './mesh';
import type { VoxelCoord } from './types';
import type { VoxelWorld } from './world';

export type LiquidContact = {
  x: number;
  y: number;
  z: number;
  axis: number;
  up: number;
  floor: number;
  amount: number;
  wall: boolean;
  lip?: { axis: number; up: number; surface: number };
};

/** Prepare a shallow, terrain-supported liquid field for the shared scalar mesher. */
export function createLiquidSupport(
  world: VoxelWorld,
  gravity: LiquidGravity,
  threshold: number,
  coord: VoxelCoord,
  margin: number,
  amountAt: (x: number, y: number, z: number) => number,
  solidOptions: Required<PlanetMeshOptions>
): {
  contactAt(position: VoxelCoord): LiquidContact | null;
  blocksCell(x: number, y: number, z: number): boolean;
  coversCell(position: VoxelCoord): boolean;
  contactNormal(contact: LiquidContact): VoxelCoord;
  refine(
    position: VoxelCoord,
    sample: ScalarSample,
    fieldAt: (position: VoxelCoord) => number
  ): ScalarSample;
  surfaceClearance(position: VoxelCoord): number;
} {
  const side = world.chunkSize + 2 * margin + 1;
  const ox = coord[0] * world.chunkSize - margin,
    oy = coord[1] * world.chunkSize - margin,
    oz = coord[2] * world.chunkSize - margin;
  const index = (x: number, y: number, z: number) => x - ox + side * (y - oy + side * (z - oz));
  const supports: (LiquidContact | null | undefined)[] = new Array(side ** 3);
  const distantSupports = new Map<string, LiquidContact | null>();
  const solids = new Uint16Array(side ** 3);
  const rawSolidAt = (x: number, y: number, z: number): number => {
    if (x < ox || y < oy || z < oz || x >= ox + side || y >= oy + side || z >= oz + side)
      return world.sampleCell([x, y, z]).occupancy / 255;
    const i = index(x, y, z);
    let value = solids[i]!;
    if (!value) {
      value = world.sampleCell([x, y, z]).occupancy + 1;
      solids[i] = value;
    }
    return (value - 1) / 255;
  };
  const smoothed = new Map<string, number>();
  const filtered = new Map<string, number>();
  const { smoothing, connectivity } = solidOptions;
  const smoothAt = (x: number, y: number, z: number): number => {
    if (!smoothing) return rawSolidAt(x, y, z);
    const key = `${x},${y},${z}`;
    const cached = smoothed.get(key);
    if (cached !== undefined) return cached;
    const value = rawSolidAt(x, y, z);
    const neighbors =
      rawSolidAt(x - 1, y, z) +
      rawSolidAt(x + 1, y, z) +
      rawSolidAt(x, y - 1, z) +
      rawSolidAt(x, y + 1, z) +
      rawSolidAt(x, y, z - 1) +
      rawSolidAt(x, y, z + 1);
    const result = value * (1 - smoothing) + ((value * 4 + neighbors) / 10) * smoothing;
    smoothed.set(key, result);
    return result;
  };
  const solidAt = (x: number, y: number, z: number): number => {
    const value = smoothAt(x, y, z);
    if (!connectivity || value >= 0.5) return value;
    const key = `${x},${y},${z}`;
    const cached = filtered.get(key);
    if (cached !== undefined) return cached;
    let best = value;
    for (const [dx, dy, dz] of [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1]
    ] as const)
      best = Math.max(
        best,
        Math.min(smoothAt(x - dx, y - dy, z - dz), smoothAt(x + dx, y + dy, z + dz))
      );
    const result = value + (best - value) * connectivity;
    filtered.set(key, result);
    return result;
  };
  const solidDensity = (x: number, y: number, z: number): number => {
    const bx = Math.floor(x),
      by = Math.floor(y),
      bz = Math.floor(z);
    const fx = x - bx,
      fy = y - by,
      fz = z - bz;
    let result = 0;
    for (let dz = 0; dz <= (fz ? 1 : 0); dz++)
      for (let dy = 0; dy <= (fy ? 1 : 0); dy++)
        for (let dx = 0; dx <= (fx ? 1 : 0); dx++)
          result +=
            solidAt(bx + dx, by + dy, bz + dz) *
            (dx ? fx : 1 - fx) *
            (dy ? fy : 1 - fy) *
            (dz ? fz : 1 - fz);
    return result;
  };
  const solidNormalAt = ([x, y, z]: VoxelCoord, fallback: VoxelCoord): VoxelCoord => {
    const radius = 0.6;
    const nx = solidDensity(x - radius, y, z) - solidDensity(x + radius, y, z);
    const ny = solidDensity(x, y - radius, z) - solidDensity(x, y + radius, z);
    const nz = solidDensity(x, y, z - radius) - solidDensity(x, y, z + radius);
    const length = Math.hypot(nx, ny, nz);
    return length > 1e-6 ? [nx / length, ny / length, nz / length] : fallback;
  };
  const supportAt = (x: number, y: number, z: number): LiquidContact | null => {
    const i = index(x, y, z),
      near = x >= ox && y >= oy && z >= oz && x < ox + side && y < oy + side && z < oz + side,
      distantKey = near ? '' : `${x},${y},${z}`,
      cached = near ? supports[i] : distantSupports.get(distantKey);
    if (cached !== undefined) return cached;
    const save = (value: LiquidContact | null) => {
      if (near) supports[i] = value;
      else distantSupports.set(distantKey, value);
      return value;
    };
    const amount = amountAt(x, y, z);
    if (amount < threshold) return save(null);
    const g =
      gravity.type === 'constant'
        ? gravity.vector
        : [
            gravity.center[0] - (x + 0.5) * world.cellSize,
            gravity.center[1] - (y + 0.5) * world.cellSize,
            gravity.center[2] - (z + 0.5) * world.cellSize
          ];
    let gravityAxis = 0;
    if (Math.abs(g[1]!) > Math.abs(g[gravityAxis]!)) gravityAxis = 1;
    if (Math.abs(g[2]!) > Math.abs(g[gravityAxis]!)) gravityAxis = 2;
    let axis = gravityAxis;
    const gravityDown = Math.sign(g[axis]!);
    let down = gravityDown;
    if (!down) return save(null);
    const here = solidAt(x, y, z);
    let ground = solidAt(
      x + (axis === 0 ? down : 0),
      y + (axis === 1 ? down : 0),
      z + (axis === 2 ? down : 0)
    );
    if (here >= 0.5) return save(null);
    let lip: LiquidContact['lip'];
    if (ground <= 0.5) {
      // A wall film needs a wet path down or up the wall. A lone wet cell
      // touching a rock still uses the free surface.
      const dx = gravityAxis === 0 ? down : 0;
      const dy = gravityAxis === 1 ? down : 0;
      const dz = gravityAxis === 2 ? down : 0;
      const wetAlongGravity =
        amountAt(x + dx, y + dy, z + dz) >= threshold ||
        amountAt(x - dx, y - dy, z - dz) >= threshold;
      for (let sideAxis = 0; sideAxis < 3; sideAxis++) {
        if (sideAxis === gravityAxis) continue;
        for (const direction of [-1, 1]) {
          const wx = x + (sideAxis === 0 ? direction : 0);
          const wy = y + (sideAxis === 1 ? direction : 0);
          const wz = z + (sideAxis === 2 ? direction : 0);
          const adjacent = solidAt(wx, wy, wz);
          const below = solidAt(wx + dx, wy + dy, wz + dz);
          const lipAmount = amountAt(wx, wy, wz);
          const atLip =
            adjacent < 0.5 &&
            below > 0.5 &&
            lipAmount >= threshold &&
            rawSolidAt(wx + dx, wy + dy, wz + dz) > 0.5;
          const wallDensity = atLip ? below : adjacent;
          if (wallDensity <= 0.5 || wallDensity <= ground) continue;
          if (!atLip && (!wetAlongGravity || rawSolidAt(wx, wy, wz) <= 0.5)) continue;
          ground = wallDensity;
          axis = sideAxis;
          down = direction;
          lip = undefined;
          if (atLip) {
            const top =
              [x, y, z][gravityAxis]! + (gravityDown * (0.5 - adjacent)) / (below - adjacent);
            lip = { axis: gravityAxis, up: -gravityDown, surface: top - gravityDown * lipAmount };
          }
        }
      }
    }
    if (ground <= 0.5) return save(null);
    const distance = (0.5 - here) / (ground - here);
    return save({
      x,
      y,
      z,
      axis,
      up: -down,
      floor: [x, y, z][axis]! + down * distance,
      amount,
      wall: axis !== gravityAxis,
      lip
    });
  };
  const weights = new Float64Array(12),
    heights = new Float64Array(12),
    volumes = new Float64Array(12);
  const terrainClearance = (position: VoxelCoord) => 0.5 - solidDensity(...position);
  const filmContacts = new Map<string, LiquidContact | null>();
  const normals = new Map<LiquidContact, VoxelCoord>();
  const filmContact = (position: VoxelCoord): LiquidContact | null => {
    const support = supportAt(...position);
    if (support) return support;
    const amount = amountAt(...position);
    if (amount < threshold) return null;
    const key = position.join(',');
    const cached = filmContacts.get(key);
    if (cached !== undefined) return cached;
    const [x, y, z] = position;
    const here = solidAt(x, y, z);
    let contact: LiquidContact | null = null;
    const connected =
      amountAt(x - 1, y, z) >= threshold ||
      amountAt(x + 1, y, z) >= threshold ||
      amountAt(x, y - 1, z) >= threshold ||
      amountAt(x, y + 1, z) >= threshold ||
      amountAt(x, y, z - 1) >= threshold ||
      amountAt(x, y, z + 1) >= threshold;
    if (here < 0.5 && connected) {
      const normal = solidNormalAt(position, [0, 0, 0]);
      let best = -Infinity;
      for (let axis = 0; axis < 3; axis++)
        for (const up of [-1, 1]) {
          const density = solidAt(
            x - (axis === 0 ? up : 0),
            y - (axis === 1 ? up : 0),
            z - (axis === 2 ? up : 0)
          );
          const alignment = normal[axis]! * up;
          if (density <= 0.5 || alignment <= best) continue;
          best = alignment;
          const floor = position[axis]! - (up * (0.5 - here)) / (density - here);
          contact = { x, y, z, axis, up, floor, amount, wall: true };
        }
    }
    filmContacts.set(key, contact);
    return contact;
  };
  const addLayer = (group: number, weight: number, height: number, amount: number) => {
    weights[group]! += weight;
    heights[group]! += weight * height;
    volumes[group]! += weight * Math.min(1, amount);
  };
  return {
    contactAt: filmContact,
    blocksCell: (x, y, z) => rawSolidAt(x, y, z) === 1,
    coversCell: (position) => solidAt(...position) >= 0.5,
    contactNormal(contact) {
      const cached = normals.get(contact);
      if (cached) return cached;
      const { x, y, z, axis, up, floor } = contact;
      const point: [number, number, number] = [x, y, z];
      const fallback: [number, number, number] = [0, 0, 0];
      point[axis] = floor;
      fallback[axis] = up;
      const normal = solidNormalAt(point, fallback);
      normals.set(contact, normal);
      return normal;
    },
    surfaceClearance(position) {
      const size = world.chunkSize,
        scale = world.cellSize;
      return (
        0.5 -
        solidDensity(
          coord[0] * size + position[0] / scale - 0.5,
          coord[1] * size + position[1] / scale - 0.5,
          coord[2] * size + position[2] / scale - 0.5
        )
      );
    },
    refine(position, original, fieldAt) {
      const [px, py, pz] = position,
        bx = Math.floor(px),
        by = Math.floor(py),
        bz = Math.floor(pz);
      let best = -Infinity,
        dryEdge = -Infinity,
        nearSupport = false,
        bridge = -Infinity;
      let contact: number | undefined;
      weights.fill(0);
      heights.fill(0);
      volumes.fill(0);
      const minX = Number.isInteger(px) ? -1 : 0,
        minY = Number.isInteger(py) ? -1 : 0,
        minZ = Number.isInteger(pz) ? -1 : 0;
      for (let dz = minZ; dz <= 1; dz++)
        for (let dy = minY; dy <= 1; dy++)
          for (let dx = minX; dx <= 1; dx++) {
            const support = filmContact([bx + dx, by + dy, bz + dz]);
            if (!support) continue;
            nearSupport = true;
            const { axis, up, floor, amount } = support;
            const da = axis === 0 ? py - support.y : px - support.x;
            const db = axis === 2 ? py - support.y : pz - support.z;
            const planeDistance = (position[axis]! - floor) * up;
            if (planeDistance < -1 || planeDistance > 1 || Math.abs(da) > 1 || Math.abs(db) > 1)
              continue;
            const weight = Math.max(0, 1 - Math.abs(da)) * Math.max(0, 1 - Math.abs(db));
            contact ??= terrainClearance(position);
            let height = Math.max(planeDistance, contact);
            if (support.lip) {
              const { axis, up, surface } = support.lip;
              height = Math.max(height, (position[axis]! - surface) * up + weight * amount);
            }
            if (!support.wall && planeDistance >= 0) {
              const above = [support.x, support.y, support.z] as [number, number, number];
              above[axis] = above[axis]! + up;
              if (amountAt(...above) >= threshold) {
                const adjacent = supportAt(...above);
                if (adjacent?.wall) {
                  // Continue a wet wall film through the last cell at its base.
                  const distance = (position[adjacent.axis]! - adjacent.floor) * adjacent.up;
                  if (weight && Math.abs(distance) <= 0.75) {
                    const group = 6 + adjacent.axis * 2 + (adjacent.up > 0 ? 1 : 0);
                    addLayer(group, weight, Math.max(distance, contact), adjacent.amount);
                  }
                } else {
                  // Project the filtered column down to the pool only when the
                  // adjacent cell is wet, so separated droplets keep their gap.
                  const projected = [...position] as [number, number, number];
                  projected[axis] = above[axis]!;
                  bridge = Math.max(bridge, fieldAt(projected));
                }
              }
            }
            // Extend below the floor for stable gradients; the solid clip
            // removes this hidden part of the field.
            if (!weight) {
              // Let the dry end of the layer meet the terrain at zero depth.
              const center = axis === 0 ? support.x : axis === 1 ? support.y : support.z;
              const groundDepth = 1 - Math.abs(floor - center);
              if (height >= -groundDepth - 1e-9)
                dryEdge = Math.max(
                  dryEdge,
                  height < 0 ? threshold + 1e-7 : threshold - height - 1e-7
                );
              continue;
            }
            const group = (support.wall ? 6 : 0) + axis * 2 + (up > 0 ? 1 : 0);
            addLayer(group, weight, height, amount);
          }
      // Bilinear interpolation yields one continuous height across supported
      // cells; the missing weight tapers the surface at the edge of a pool.
      let wall = -Infinity;
      for (let group = 0; group < volumes.length; group++) {
        if (!weights[group]) continue;
        const field = threshold + volumes[group]! - heights[group]! / weights[group]!;
        if (group < 6) best = Math.max(best, field);
        else wall = Math.max(wall, field);
      }
      // Round the concave junction where the two thin layers meet. The
      // blend is local and cannot grow the surface by more than radius / 4.
      const radius = 0.35;
      const blend = Math.max(0, radius - Math.abs(best - wall));
      if (blend > 0) best = Math.max(best, wall) + (blend * blend) / (4 * radius);
      else best = Math.max(best, wall);
      if (best === -Infinity) best = dryEdge;
      best = Math.max(best, bridge);
      // A sub-threshold free field is not visible on its own. Letting it
      // dominate the supported field artificially raises thin water at edges.
      let value =
        best === -Infinity
          ? nearSupport && original.value <= 0
            ? threshold - 1
            : original.value
          : original.value >= threshold
            ? Math.max(original.value, best)
            : best;
      return value === original.value
        ? original
        : { value, materialId: value >= threshold ? 1 : original.materialId };
    }
  };
}

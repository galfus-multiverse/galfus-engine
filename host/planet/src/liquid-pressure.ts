import type { LiquidSimulation } from './liquid';
import { negativeRegionNeighbors } from './region-neighbors';
import type { VoxelCoord } from './types';

function dominantAxis(x: number, y: number, z: number): 0 | 1 | 2 {
  if (Math.abs(y) > Math.abs(x)) return Math.abs(z) > Math.abs(y) ? 2 : 1;
  return Math.abs(z) > Math.abs(x) ? 2 : 0;
}

/** Approximate the pressure of connected liquid above each cell using the leased snapshot. */
export function createLateralPressure(
  liquid: LiquidSimulation,
  regions: readonly VoxelCoord[],
  positive: Int32Array,
  amounts: Float64Array,
  capacities: Float64Array
): ((a: number, b: number, faceGravity: number) => number) | undefined {
  const { gravity, gravityScale } = liquid;
  const strength = gravity.type === 'constant' ? Math.hypot(...gravity.vector) : gravity.strength;
  if (!gravityScale || !strength) return undefined;

  const { cellSize, chunkSize: size } = liquid.world;
  const count = size ** 3;
  const strides = [1, size, size * size];
  const negative = negativeRegionNeighbors(positive);
  const fixedAxis = gravity.type === 'constant' ? dominantAxis(...gravity.vector) : 0;
  const fixedDirection = gravity.type === 'constant' ? -Math.sign(gravity.vector[fixedAxis]) : 0;
  const above = (cell: number) => {
    const region = Math.floor(cell / count);
    const local = cell % count;
    const x = local % size,
      y = Math.floor(local / size) % size,
      z = Math.floor(local / strides[2]!);
    let axis = fixedAxis,
      direction = fixedDirection;
    if (gravity.type === 'radial') {
      const coord = regions[region]!;
      const dx = (coord[0] * size + x + 0.5) * cellSize - gravity.center[0],
        dy = (coord[1] * size + y + 0.5) * cellSize - gravity.center[1],
        dz = (coord[2] * size + z + 0.5) * cellSize - gravity.center[2];
      axis = dominantAxis(dx, dy, dz);
      direction = Math.sign(axis === 0 ? dx : axis === 1 ? dy : dz);
      if (!direction) return -1;
    }
    const next = (axis === 0 ? x : axis === 1 ? y : z) + direction;
    const stride = strides[axis]!;
    if (next >= 0 && next < size) return cell + direction * stride;
    const neighbor = (direction > 0 ? positive : negative)[region * 3 + axis]!;
    return neighbor < 0 ? -1 : neighbor * count + local - direction * (size - 1) * stride;
  };

  let memo: Float64Array | undefined;
  const path: number[] = [];
  const head = (cell: number) => {
    if (!amounts[cell]) return 0;
    memo ??= new Float64Array(amounts.length);
    let upper = cell;
    // A dry, solid or unleased cell interrupts the column. Zero is reserved
    // for unvisited cells; -1 caches the absence of pressure from above.
    while (!memo[upper]) {
      const next = above(upper);
      if (next < 0 || !amounts[next]) {
        memo[upper] = -1;
        break;
      }
      path.push(upper);
      upper = next;
    }
    let pressure = Math.max(0, memo[upper]!);
    while (path.length) {
      const lower = path.pop()!;
      // A shallow layer carries less of the load from the cell above it.
      pressure = (amounts[upper]! + pressure) * (amounts[lower]! / capacities[lower]!);
      memo[lower] = pressure || -1;
      upper = lower;
    }
    return pressure;
  };

  return (a, b, component) => {
    const alignment = component / strength;
    const lateral = Math.max(0, 1 - alignment * alignment);
    if (!lateral) return 0;
    const difference = head(a) - head(b);
    // Bound the extra drive so a tall column cannot empty a floor cell at once.
    return difference
      ? Math.max(-1, Math.min(1, difference)) * lateral * strength * gravityScale
      : 0;
  };
}

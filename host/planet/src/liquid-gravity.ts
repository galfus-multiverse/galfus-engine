import type { LiquidGravity } from './liquid-types';
import type { VoxelCoord } from './types';
import { finite } from './validation';

export function copyGravity(gravity: LiquidGravity): LiquidGravity {
  if (gravity.type === 'constant') {
    if (gravity.vector.length !== 3) throw new Error('Gravity must have three components');
    gravity.vector.forEach((v) => finite(v, 'gravity', -Infinity));
    return Object.freeze({
      type: 'constant',
      vector: Object.freeze([...gravity.vector]) as VoxelCoord
    });
  }
  if (gravity.type !== 'radial' || gravity.center.length !== 3) throw new Error('Invalid gravity');
  gravity.center.forEach((v) => finite(v, 'gravity center', -Infinity));
  finite(gravity.strength, 'gravity strength', 0);
  return Object.freeze({
    type: 'radial',
    center: Object.freeze([...gravity.center]) as VoxelCoord,
    strength: gravity.strength
  });
}

/** Gravity component at the shared face between cells, measured along +axis. */
export function faceGravity(
  gravity: LiquidGravity,
  x: number,
  y: number,
  z: number,
  axis: number,
  cellSize: number
): number {
  if (gravity.type === 'constant') return gravity.vector[axis]!;
  const p = [(x + 0.5) * cellSize, (y + 0.5) * cellSize, (z + 0.5) * cellSize];
  p[axis]! += 0.5 * cellSize;
  const dx = p[0]! - gravity.center[0],
    dy = p[1]! - gravity.center[1],
    dz = p[2]! - gravity.center[2];
  const length = Math.hypot(dx, dy, dz);
  if (!Number.isFinite(length)) throw new RangeError('Gravity position exceeds finite range');
  return length === 0 ? 0 : (-gravity.strength * [dx, dy, dz][axis]!) / length;
}

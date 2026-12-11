import type { VoxelCell, VoxelCoord, VoxelGenerator } from './types';
import { finite, integer } from './validation';

export interface SolidGeneratorOptions {
  readonly materialId: number;
  /** Distance over which depth reaches maximum compaction; in world units. */
  readonly compactionDepth: number;
}

function validate(options: SolidGeneratorOptions): void {
  integer(options.materialId, 'material id', 1, 65535);
  finite(options.compactionDepth, 'compaction depth', Number.MIN_VALUE);
}

function cell(depth: number, options: SolidGeneratorOptions): VoxelCell {
  if (depth <= 0) return { materialId: 0, occupancy: 0, compaction: 0 };
  return {
    materialId: options.materialId,
    occupancy: 255,
    compaction: Math.round(Math.min(depth / options.compactionDepth, 1) * 255)
  };
}

/** Flat terrain at y <= height, sampled at the cell center. */
export function createFlatGenerator(
  options: SolidGeneratorOptions & { readonly height: number }
): VoxelGenerator {
  validate(options);
  finite(options.height, 'height', -Infinity);
  const config = { ...options };
  return Object.freeze({
    version: 'flat-v1',
    sample(position: VoxelCoord, cellSize: number): VoxelCell {
      return cell(config.height - (position[1] + 0.5) * cellSize, config);
    }
  });
}

/** Solid sphere sampled at cell centers; depth is the distance from the surface. */
export function createSphereGenerator(
  options: SolidGeneratorOptions & { readonly center: VoxelCoord; readonly radius: number }
): VoxelGenerator {
  validate(options);
  finite(options.radius, 'radius', Number.MIN_VALUE);
  options.center.forEach((n) => finite(n, 'center', -Infinity));
  const config = { ...options, center: [...options.center] as VoxelCoord };
  return Object.freeze({
    version: 'sphere-v1',
    sample(position: VoxelCoord, cellSize: number): VoxelCell {
      const [x, y, z] = position;
      const [cx, cy, cz] = config.center;
      const distance = Math.hypot(
        (x + 0.5) * cellSize - cx,
        (y + 0.5) * cellSize - cy,
        (z + 0.5) * cellSize - cz
      );
      return cell(config.radius - distance, config);
    }
  });
}

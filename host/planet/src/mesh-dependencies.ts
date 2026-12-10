import { FILM_COLUMN_REACH } from './liquid-film-columns';
import { hasLiquidGravity, type LiquidMeshOptions, resolveLiquidMeshOptions } from './liquid-mesh';
import type { LiquidGravity } from './liquid-types';
import { DEFAULT_MESH_CONNECTIVITY, type PlanetMeshOptions } from './mesh';
import type { VoxelCoord } from './types';

export function solidMeshReach(options?: PlanetMeshOptions): number {
  return (
    1 +
    Number(!!options?.smoothing) +
    Number(!!(options?.connectivity ?? DEFAULT_MESH_CONNECTIVITY))
  );
}

export function liquidMeshReach(options: LiquidMeshOptions, gravity?: LiquidGravity) {
  const mesh = resolveLiquidMeshOptions(options);
  const supported = mesh.surfaceSupport && hasLiquidGravity(gravity);
  const filtering = Number(!!mesh.smoothing) + Number(!!mesh.connectivity);
  return {
    dry: Math.max(supported ? 2 : 0, filtering),
    full:
      1 +
      filtering +
      (supported ? 2 + FILM_COLUMN_REACH + solidMeshReach(mesh.solidMeshOptions) : 0)
  };
}

export function* meshNeighbors(
  coord: VoxelCoord,
  size: number,
  reach: number
): Iterable<VoxelCoord> {
  const min = Math.floor(-reach / size),
    max = Math.floor((size + reach) / size);
  for (let z = min; z <= max; z++)
    for (let y = min; y <= max; y++)
      for (let x = min; x <= max; x++) yield [coord[0] + x, coord[1] + y, coord[2] + z];
}

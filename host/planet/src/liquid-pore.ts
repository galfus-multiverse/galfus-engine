import type { VoxelCell } from './types';
import type { VoxelWorld } from './world';

/** Porosity describes capacity inside the solid bulk, not additional free volume. */
export function poreProperties(
  world: VoxelWorld,
  cell: VoxelCell
): { capacity: number; permeability: number } {
  if (cell.occupancy === 0) return { capacity: 0, permeability: 0 };
  const material = world.materials.effective(cell.materialId, cell.compaction);
  return {
    capacity: (cell.occupancy / 255) * material.porosity,
    permeability: material.permeability
  };
}

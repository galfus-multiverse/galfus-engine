/** Integer cell or chunk coordinate. */
export type VoxelCoord = readonly [number, number, number];

/** Occupancy and compaction use integer units in [0, 255]. Material 0 means empty. */
export interface VoxelCell {
  readonly materialId: number;
  readonly occupancy: number;
  readonly compaction: number;
}

export interface MaterialDefinition {
  readonly id: number;
  readonly name: string;
  readonly density: number;
  readonly hardness: number;
  readonly porosity: number;
  readonly permeability: number;
  /** Optional gameplay erosion/settling parameters. Rates are occupancy units per second. */
  readonly erosion?: {
    readonly threshold: number;
    readonly rate: number;
    readonly settlingRate: number;
  };
  /** Optional downward granular relaxation rate in occupancy units per second. */
  readonly granular?: { readonly rate: number };
  /** Multipliers at full compaction, interpolated linearly from 1 at zero compaction. */
  readonly compaction: {
    readonly density: number;
    readonly hardness: number;
    readonly porosity: number;
    readonly permeability: number;
  };
}

export interface EffectiveMaterial {
  readonly density: number;
  readonly hardness: number;
  readonly porosity: number;
  readonly permeability: number;
}

/** A generator must be deterministic and side-effect-free for its configuration and coordinates. */
export interface VoxelGenerator {
  readonly version: string;
  sample(position: VoxelCoord, cellSize: number): VoxelCell;
}

export interface ChunkSnapshot {
  readonly coord: VoxelCoord;
  readonly revision: number;
  readonly edited: boolean;
  /** Copies ordered as x + size * (y + size * z). */
  readonly materials: Uint16Array;
  readonly occupancy: Uint8Array;
  readonly compaction: Uint8Array;
}

import type { VoxelCoord } from './types';

/** Gameplay gravity. Radial strength is constant outside the zero-gravity center. */
export type LiquidGravity =
  | { readonly type: 'constant'; readonly vector: VoxelCoord }
  | { readonly type: 'radial'; readonly center: VoxelCoord; readonly strength: number };

export interface LiquidOptions {
  /** Fixed seconds per step. */
  readonly stepSeconds: number;
  readonly gravity: LiquidGravity;
  /** Gameplay transfer coefficient; limited internally for stable steps. */
  readonly mobility?: number;
  /** Positive gameplay resistance applied to liquid movement through pores. */
  readonly viscosity?: number;
  readonly gravityScale?: number;
  readonly maxFlow?: number;
  readonly flowEpsilon?: number;
  /** Ignore proposed transfers no larger than this cell-volume fraction; inventory stays at the source. */
  readonly minTransfer?: number;
  /** Upper bound for cells in one atomic group. */
  readonly maxCellsPerStep?: number;
  /** Bound cached face proposals; dense steps recompute instead. Set zero to disable caching. */
  readonly maxCachedFaces?: number;
}

export interface LiquidCell {
  /** Liquid volume as a fraction of total cell volume. */
  readonly amount: number;
  /** Mean local transfer direction and intensity in world axes, gameplay units per second. */
  readonly flow: VoxelCoord;
}

export interface LiquidStats {
  readonly liquidChunks: number;
  readonly residentBytes: number;
  readonly activeCells: number;
  /** Cells examined for liquid capacity and transport in the last step. */
  readonly candidateCells: number;
  /** Resident cells with nonzero inventory; activeCells counts the last leased group. */
  readonly wetFreeCells: number;
  readonly wetPoreCells: number;
  readonly lastStepMs: number;
  readonly lastTemporaryBytes: number;
  readonly pendingJobs: number;
  readonly sourceTotal: number;
  readonly sinkTotal: number;
  readonly totalLiquid: number;
  readonly freeLiquid: number;
  readonly poreLiquid: number;
}

export interface PoreCell {
  readonly amount: number;
  readonly capacity: number;
  readonly saturation: number;
  readonly permeability: number;
}

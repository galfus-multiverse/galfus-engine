import type { VoxelCoord } from './types';
import type { VoxelCell } from './types';

export interface LiquidTransfer {
  readonly source: number;
  readonly destination: number;
  readonly volume: number;
}
export interface PoreTransfer extends LiquidTransfer {
  readonly sourcePore: boolean;
  readonly destinationPore: boolean;
  readonly secondaryAllowed?: boolean;
}
export interface PorousTransport {
  readonly initialFree: Float64Array;
  readonly initialPore: Float64Array;
  readonly transfers: readonly PoreTransfer[];
}
export interface PreparedTransport {
  commit(): void;
  rollback(): void;
}
export interface LiquidTransport {
  readonly needsPoreTransfers?: boolean;
  readonly phase?: 'primary' | 'secondary';
  validateSolid?(position: VoxelCoord, cell: VoxelCell): void;
  validatePrimaryChange?(position: VoxelCoord, pore: boolean): void;
  prepare(
    regions: readonly VoxelCoord[],
    initialFree: Float64Array,
    transfers: readonly LiquidTransfer[],
    porous?: PorousTransport
  ): PreparedTransport;
}

export interface PhasePrepared extends PreparedTransport {
  readonly initialPrimary: Float64Array;
  readonly initialSecondary: Float64Array;
  readonly secondaryAfterFree: Float64Array;
  readonly initialSecondaryPore: Float64Array;
  readonly primaryTransfers: readonly LiquidTransfer[];
  readonly secondaryTransfers: readonly LiquidTransfer[];
  readonly primaryPorous?: PorousTransport;
  readonly secondaryPorous?: PorousTransport;
  /** Continue a staged free-flow result through porous exchange exactly once. */
  resume(porous: PorousTransport, finalFree: Float64Array, finalPore: Float64Array): void;
}
export interface LiquidPhaseTransport {
  prepare(
    regions: readonly VoxelCoord[],
    initialFree: Float64Array,
    transfers: readonly LiquidTransfer[],
    finalFree: Float64Array,
    porous: PorousTransport | undefined,
    finalPore: Float64Array | undefined
  ): PhasePrepared;
  secondaryAmount(position: VoxelCoord, pore: boolean): number;
  copySecondary(coord: VoxelCoord, pore: boolean): Float64Array | undefined;
  readonly secondaryViscosity: number;
  readonly minPorePermeability: number;
  primaryFlow(position: VoxelCoord): VoxelCoord;
}

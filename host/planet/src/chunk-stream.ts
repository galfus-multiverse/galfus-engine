import type { LiquidGravity } from './liquid-types';
import type { MaterialDefinition, VoxelCoord } from './types';
import type { PlanetWorkerCommand } from './worker-types';

export type PlanetCommand =
  | Extract<PlanetWorkerCommand, { kind: 'solid' | 'liquid' }>
  | { readonly kind: 'pause'; readonly paused: boolean }
  | { readonly kind: 'action'; readonly name: string };

export type PlanetCommandResult = number | null;

export interface PlanetWorldInfo {
  readonly chunkSize: number;
  readonly cellSize: number;
  readonly materials: readonly MaterialDefinition[];
  readonly gravity?: LiquidGravity;
  readonly maxFlow: number;
  readonly phases: 1 | 2;
  /** Inclusive chunk bounds. Cells outside them are known air. */
  readonly bounds?: { readonly min: VoxelCoord; readonly max: VoxelCoord };
}

interface ChunkUpdate {
  readonly coord: VoxelCoord;
  readonly revision: number;
}

export type PlanetChunkUpdate =
  | (ChunkUpdate & { readonly kind: 'snapshot'; readonly cells: Uint8Array })
  | (ChunkUpdate & {
      readonly kind: 'delta';
      readonly baseRevision: number;
      readonly indices: Uint32Array;
      readonly cells: Uint8Array;
    })
  | (ChunkUpdate & { readonly kind: 'empty' });

export interface PlanetChunkBatch {
  /** Delivery order within one session. */
  readonly sequence: number;
  /** Changes when a remote strategy reconnects to a fresh session. */
  readonly generation?: number;
  readonly tick: number;
  readonly updates: readonly PlanetChunkUpdate[];
}

export interface PlanetConnection {
  connect(context: { updatesPort: MessagePort; signal: AbortSignal }): Promise<PlanetSession>;
}

export interface PlanetSession {
  readonly world: PlanetWorldInfo;
  setInterest(coords: readonly VoxelCoord[]): void;
  requestSnapshots(coords: readonly VoxelCoord[]): void;
  request(command: PlanetCommand): Promise<PlanetCommandResult>;
  onError?(listener: (error: Error) => void): () => void;
  onState?(listener: (state: PlanetConnectionState) => void): () => void;
  close(): Promise<void>;
}

// Cell layout is shared by local, replay and network strategies. Amounts are
// lossless. Flow is already stored as f32 by the authoritative simulations.
export const cellStride = (world: PlanetWorldInfo) => 4 + 20 * world.phases;
export const chunkKey = (coord: VoxelCoord) => coord.join(',');
export const containsChunk = (world: PlanetWorldInfo, coord: VoxelCoord) =>
  !world.bounds ||
  coord.every((n, axis) => n >= world.bounds!.min[axis]! && n <= world.bounds!.max[axis]!);

export function validateChunkCoord(coord: VoxelCoord, size: number): void {
  if (
    !Array.isArray(coord) ||
    coord.length !== 3 ||
    coord.some(
      (n) =>
        !Number.isSafeInteger(n * size) ||
        !Number.isSafeInteger(n * size + size - 1) ||
        !Number.isSafeInteger(n)
    )
  )
    throw new RangeError('Invalid chunk coordinate');
}

export function chunkTransfers(batch: PlanetChunkBatch): ArrayBuffer[] {
  return batch.updates.flatMap((update) =>
    update.kind === 'empty'
      ? []
      : update.kind === 'snapshot'
        ? [update.cells.buffer as ArrayBuffer]
        : [update.indices.buffer as ArrayBuffer, update.cells.buffer as ArrayBuffer]
  );
}

export type PlanetConnectionState = 'connected' | 'reconnecting';

import type { ImmiscibleOptions, PhaseCell } from './immiscible';
import type { LiquidCell, LiquidOptions, LiquidStats, PoreCell } from './liquid-types';
import type { LiquidMesh, LiquidMeshOptions } from './liquid-mesh';
import type { PlanetMesh, PlanetMeshOptions } from './mesh';
import type { PlanetSchedulerOptions, PlanetSchedulerStats, RegionMode } from './scheduler';
import type { SedimentOptions } from './sediment';
import type { SoluteOptions } from './solute';
import type {
  ChunkSnapshot,
  MaterialDefinition,
  VoxelCell,
  VoxelCoord,
  VoxelGenerator
} from './types';
import type { CompactionChange } from './compaction';

export interface PlanetWorkerMaterialColor {
  readonly materialId: number;
  readonly color: readonly [number, number, number, number];
}

export interface PlanetWorkerConfig {
  readonly materials: readonly MaterialDefinition[];
  readonly generator:
    | {
        readonly type: 'flat';
        readonly materialId: number;
        readonly height: number;
        readonly compactionDepth: number;
      }
    | {
        readonly type: 'sphere';
        readonly materialId: number;
        readonly center: VoxelCoord;
        readonly radius: number;
        readonly compactionDepth: number;
      }
    | { readonly type: 'custom'; readonly name: string; readonly options?: unknown };
  readonly chunkSize?: number;
  readonly cellSize?: number;
  readonly maxChunks: number;
  readonly liquid: LiquidOptions;
  readonly phase?: ImmiscibleOptions;
  readonly scheduler: PlanetSchedulerOptions;
  readonly sediment?: SedimentOptions;
  readonly primarySolute?: Omit<SoluteOptions, 'phase'>;
  readonly secondarySolute?: Omit<SoluteOptions, 'phase'>;
}
/** Custom generator factories live in the worker bundle; only their options cross the boundary. */
export interface PlanetWorkerRuntimeOptions {
  readonly generators?: Readonly<Record<string, (options: unknown) => VoxelGenerator>>;
}
export type PlanetWorkerCommand =
  | { readonly kind: 'init'; readonly config: PlanetWorkerConfig }
  | { readonly kind: 'mode'; readonly coord: VoxelCoord; readonly mode: RegionMode }
  | { readonly kind: 'unregister'; readonly coord: VoxelCoord }
  | { readonly kind: 'releaseChunk'; readonly coord: VoxelCoord }
  | { readonly kind: 'releaseLiquidChunk'; readonly coord: VoxelCoord }
  | {
      readonly kind: 'solid';
      readonly position: VoxelCoord;
      readonly operation: 'set';
      readonly cell: VoxelCell;
    }
  | {
      readonly kind: 'solid';
      readonly position: VoxelCoord;
      readonly operation: 'add';
      readonly materialId: number;
      readonly amount: number;
      readonly compaction?: number;
    }
  | {
      readonly kind: 'solid';
      readonly position: VoxelCoord;
      readonly operation: 'remove';
      readonly amount: number;
    }
  | {
      readonly kind: 'liquid';
      readonly position: VoxelCoord;
      readonly phase: 'primary' | 'secondary';
      readonly compartment: 'free' | 'pore';
      readonly operation: 'add' | 'remove';
      readonly amount: number;
    }
  | {
      readonly kind: 'agitate';
      readonly position: VoxelCoord;
      readonly intensity: number;
      readonly compartment: 'free' | 'pore';
    }
  | {
      readonly kind: 'component';
      readonly position: VoxelCoord;
      readonly component: 'sediment' | 'primarySolute' | 'secondarySolute';
      readonly operation: 'add' | 'remove';
      readonly materialId: number;
      readonly mass: number;
      readonly compartment?: 'free' | 'pore';
    }
  | {
      readonly kind: 'step';
      readonly simulation:
        'liquid' | 'phase' | 'sediment' | 'primarySolute' | 'secondarySolute' | 'compaction';
      readonly regions: readonly VoxelCoord[];
      readonly changes?: readonly CompactionChange[];
    }
  | {
      readonly kind: 'cell';
      readonly position: VoxelCoord;
      readonly materialIds?: readonly number[];
    }
  | { readonly kind: 'chunk'; readonly coord: VoxelCoord }
  | {
      readonly kind: 'mesh';
      readonly coord: VoxelCoord;
      readonly surface: 'solid' | 'primary' | 'secondary';
      readonly options?: LiquidMeshOptions;
      readonly solidOptions?: PlanetMeshOptions;
      readonly colors?: readonly PlanetWorkerMaterialColor[];
    }
  | { readonly kind: 'stats' }
  | { readonly kind: 'dispose' };
export interface PlanetWorkerCell {
  readonly solid: VoxelCell;
  readonly liquid: LiquidCell;
  readonly pore: PoreCell;
  readonly phases?: PhaseCell;
  readonly porePhases?: PhaseCell;
  readonly components?: readonly {
    readonly materialId: number;
    readonly sediment?: number;
    readonly primaryFree?: number;
    readonly primaryPore?: number;
    readonly secondaryFree?: number;
    readonly secondaryPore?: number;
  }[];
}
export interface PlanetWorkerStats {
  readonly scheduler: PlanetSchedulerStats;
  readonly liquid: LiquidStats;
  readonly phase?: { readonly free: number; readonly pore: number; readonly dispersed: number };
  readonly sediment?: readonly (readonly [number, number])[];
  readonly primarySolute?: readonly (readonly [number, number])[];
  readonly secondarySolute?: readonly (readonly [number, number])[];
}
export interface PlanetWorkerResults {
  init: null;
  mode: null;
  unregister: boolean;
  releaseChunk: boolean;
  releaseLiquidChunk: boolean;
  solid: null;
  liquid: null;
  agitate: null;
  component: null;
  step: { readonly committed: boolean; readonly blocked: boolean };
  cell: PlanetWorkerCell;
  chunk: ChunkSnapshot;
  mesh: PlanetMesh | LiquidMesh;
  stats: PlanetWorkerStats;
  dispose: null;
}
export interface PlanetWorkerRequest {
  readonly id: number;
  readonly expectedRevision?: number;
  readonly command: PlanetWorkerCommand;
}
export type PlanetWorkerResponse =
  | {
      readonly id: number;
      readonly ok: true;
      readonly revision: number | null;
      readonly result: unknown;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly revision: number | null;
      readonly error: { readonly code: 'stale' | 'invalid' | 'failed'; readonly message: string };
    };
/** Minimal browser Worker/MessagePort-compatible interface. */
export interface PlanetWorkerPort {
  start?(): void;
  postMessage(message: unknown): void;
  postMessage(message: unknown, transfer: ArrayBuffer[]): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  addEventListener(type: 'error' | 'messageerror', listener: (event: Event) => void): void;
  removeEventListener(type: 'error' | 'messageerror', listener: (event: Event) => void): void;
}

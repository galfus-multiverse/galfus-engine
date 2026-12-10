import {
  cellStride,
  chunkKey,
  containsChunk,
  type PlanetChunkBatch,
  type PlanetChunkUpdate,
  type PlanetCommand,
  type PlanetCommandResult,
  type PlanetSession,
  type PlanetWorldInfo,
  validateChunkCoord
} from './chunk-stream';
import type { LiquidSurfaceSource } from './liquid-mesh';
import type { VoxelCoord } from './types';
import type { VoxelWorld } from './world';
import { PlanetWorkerRuntime } from './worker-runtime';
import type {
  PlanetWorkerCommand,
  PlanetWorkerConfig,
  PlanetWorkerRuntimeOptions
} from './worker-types';

export interface PlanetAuthorityConfig extends PlanetWorkerConfig {
  readonly simulationRegions: readonly VoxelCoord[];
  readonly bounds?: PlanetWorldInfo['bounds'];
}

export interface PlanetAuthorityWorld {
  readonly world: VoxelWorld;
  readonly primary: LiquidSurfaceSource;
  readonly secondary?: LiquidSurfaceSource;
  readonly bounds?: PlanetWorldInfo['bounds'];
  readonly stepSeconds: number;
  step(): void;
  request(command: Exclude<PlanetCommand, { kind: 'pause' }>): PlanetCommandResult;
  dispose(): void;
}

export function createPlanetAuthorityWorld(
  config: PlanetAuthorityConfig,
  options: PlanetWorkerRuntimeOptions = {}
): PlanetAuthorityWorld {
  const runtime = new PlanetWorkerRuntime(options);
  let id = 0;
  let revision: number | undefined;
  const execute = (command: PlanetWorkerCommand) => {
    const { response } = runtime.handle({ id: ++id, expectedRevision: revision, command });
    if (!response.ok) throw new Error(response.error.message);
    revision = response.revision ?? undefined;
    return response.result;
  };
  try {
    execute({ kind: 'init', config });
    for (const coord of config.simulationRegions) execute({ kind: 'mode', coord, mode: 'active' });
    const { world, liquid, phase } = runtime.publicationState;
    return {
      world,
      primary: phase?.primarySurface ?? liquid,
      secondary: phase?.secondarySurface,
      bounds: config.bounds,
      stepSeconds: config.liquid.stepSeconds,
      step() {
        if (!config.simulationRegions.length) return;
        execute({
          kind: 'step',
          simulation: phase ? 'phase' : 'liquid',
          regions: config.simulationRegions
        });
      },
      request(command) {
        if (command.kind !== 'solid' && command.kind !== 'liquid')
          throw new Error('Unsupported authority command');
        execute(command);
        return null;
      },
      dispose: () => runtime.close()
    };
  } catch (error) {
    runtime.close();
    throw error;
  }
}

interface Snapshot {
  readonly signature: string;
  readonly revision: number;
  readonly cells: Uint8Array | null;
}
export interface PlanetAuthoritySession extends PlanetSession {
  acknowledge(sequence: number): void;
}

function delta(before: Uint8Array, after: Uint8Array, stride: number) {
  const indices: number[] = [];
  const old = new Uint32Array(before.buffer, before.byteOffset, before.byteLength / 4);
  const next = new Uint32Array(after.buffer, after.byteOffset, after.byteLength / 4);
  const words = stride / 4;
  for (let i = 0; i < old.length; i += words) {
    for (let j = 0; j < words; j++) {
      if (old[i + j] === next[i + j]) continue;
      indices.push(i / words);
      break;
    }
  }
  if (indices.length * (stride + 4) >= after.byteLength) return undefined;
  const cells = new Uint8Array(indices.length * stride);
  for (let i = 0; i < indices.length; i++) {
    const offset = indices[i]! * stride;
    cells.set(after.subarray(offset, offset + stride), i * stride);
  }
  return { indices: new Uint32Array(indices), cells };
}

/** Owns the clock and publishes committed world state to independent subscribers. */
export class PlanetAuthority {
  readonly world: PlanetWorldInfo;
  private paused = false;
  private disposed = false;
  private tick = 0;
  private readonly clients = new Set<() => void>();
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly cache = new Map<string, Snapshot>();

  constructor(
    private readonly simulation: PlanetAuthorityWorld,
    private readonly onError: (error: unknown) => void = console.error
  ) {
    this.world = {
      chunkSize: simulation.world.chunkSize,
      cellSize: simulation.world.cellSize,
      materials: simulation.world.materials.definitions(),
      gravity: simulation.primary.gravity,
      maxFlow: simulation.primary.maxFlow,
      phases: simulation.secondary ? 2 : 1,
      bounds: simulation.bounds
    };
    this.timer = setInterval(() => {
      if (this.paused) return;
      try {
        this.simulation.step();
        this.tick++;
        this.publish();
      } catch (error) {
        this.paused = true;
        this.onError(error);
      }
    }, simulation.stepSeconds * 1000);
  }

  open(publish: (batch: PlanetChunkBatch) => void): PlanetAuthoritySession {
    if (this.disposed) throw new Error('Authority is closed');
    let interest = new Map<string, VoxelCoord>();
    const baselines = new Map<string, Snapshot>();
    const forced = new Set<string>();
    let sequence = 0,
      awaiting = 0,
      closed = false;
    const flush = () => {
      if (closed || awaiting) return;
      const updates: PlanetChunkUpdate[] = [];
      for (const [key, coord] of interest) {
        const old = baselines.get(key);
        const next = this.snapshot(coord, old);
        const force = forced.delete(key);
        if (old === next && !force) continue;
        baselines.set(key, next);
        const update = { coord, revision: next.revision };
        if (!next.cells) {
          if (!old || old.cells || force) updates.push({ ...update, kind: 'empty' });
          else baselines.set(key, { ...old, signature: next.signature });
          continue;
        }
        if (old?.cells && !force) {
          const patch = delta(old.cells, next.cells, cellStride(this.world));
          if (patch) {
            if (patch.indices.length)
              updates.push({ ...update, kind: 'delta', baseRevision: old.revision, ...patch });
            else baselines.set(key, { ...old, signature: next.signature });
            continue;
          }
        }
        updates.push({ ...update, kind: 'snapshot', cells: next.cells.slice() });
      }
      if (updates.length) {
        awaiting = ++sequence;
        publish({ sequence, tick: this.tick, updates });
      }
    };
    this.clients.add(flush);
    return {
      world: this.world,
      setInterest: (coords) => {
        if (closed) return;
        if (!Array.isArray(coords) || coords.length > 4096)
          throw new RangeError('Too many subscribed chunks');
        const next = new Map<string, VoxelCoord>();
        for (const coord of coords) {
          validateChunkCoord(coord, this.world.chunkSize);
          if (containsChunk(this.world, coord))
            next.set(chunkKey(coord), [coord[0]!, coord[1]!, coord[2]!]);
        }
        for (const key of baselines.keys()) if (!next.has(key)) baselines.delete(key);
        for (const key of forced) if (!next.has(key)) forced.delete(key);
        interest = next;
        flush();
        this.cache.clear();
      },
      requestSnapshots: (coords) => {
        if (!Array.isArray(coords) || coords.length > 4096)
          throw new RangeError('Too many requested snapshots');
        for (const coord of coords) {
          validateChunkCoord(coord, this.world.chunkSize);
          const key = chunkKey(coord);
          if (interest.has(key)) forced.add(key);
        }
        flush();
        this.cache.clear();
      },
      acknowledge: (sequence) => {
        if (awaiting !== sequence || !awaiting) return;
        awaiting = 0;
        flush();
        this.cache.clear();
      },
      request: async (command) => {
        if (closed || this.disposed) throw new Error('Authority session is closed');
        if (command.kind === 'pause') {
          if (typeof command.paused !== 'boolean') throw new TypeError('Invalid pause state');
          this.paused = command.paused;
          return null;
        }
        const result = this.simulation.request(command);
        this.tick++;
        this.publish();
        return result;
      },
      close: async () => {
        closed = true;
        this.clients.delete(flush);
        baselines.clear();
        interest.clear();
        forced.clear();
      }
    };
  }

  private publish(): void {
    try {
      for (const flush of this.clients) flush();
    } finally {
      this.cache.clear();
    }
  }

  private snapshot(coord: VoxelCoord, previous?: Snapshot): Snapshot {
    const key = chunkKey(coord);
    const cached = this.cache.get(key);
    const { world, primary, secondary } = this.simulation;
    const signature = [
      world.solidRevision(coord),
      primary.freeSurfaceRevision?.(coord) ?? world.revision,
      secondary ? (secondary.freeSurfaceRevision?.(coord) ?? world.revision) : 0
    ].join(',');
    if (previous?.signature === signature) return previous;
    if (cached) return cached;
    const { chunkSize: size } = this.world;
    const stride = cellStride(this.world);
    const cells = new Uint8Array(size ** 3 * stride);
    const view = new DataView(cells.buffer);
    let wetOrSolid = false;
    for (let z = 0, offset = 0; z < size; z++)
      for (let y = 0; y < size; y++)
        for (let x = 0; x < size; x++, offset += stride) {
          const pos: VoxelCoord = [coord[0] * size + x, coord[1] * size + y, coord[2] * size + z];
          const solid = world.sampleCell(pos);
          if (solid.occupancy) {
            wetOrSolid = true;
            view.setUint16(offset, solid.materialId, true);
            view.setUint8(offset + 2, solid.occupancy);
            view.setUint8(offset + 3, solid.compaction);
          }
          for (let phase = 0; phase < this.world.phases; phase++) {
            const liquid = (phase === 0 ? primary : secondary!).getCell(pos);
            if (liquid.amount === 0 && liquid.flow.every((value) => value === 0)) continue;
            wetOrSolid = true;
            const at = offset + 4 + phase * 20;
            view.setFloat64(at, liquid.amount, true);
            for (let axis = 0; axis < 3; axis++)
              view.setFloat32(at + 8 + axis * 4, liquid.flow[axis]!, true);
          }
        }
    const snapshot = { signature, revision: this.tick, cells: wetOrSolid ? cells : null };
    this.cache.set(key, snapshot);
    return snapshot;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.timer);
    this.clients.clear();
    this.cache.clear();
    this.simulation.dispose();
  }
}

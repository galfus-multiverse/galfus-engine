import {
  cellStride,
  chunkKey,
  containsChunk,
  type PlanetChunkBatch,
  type PlanetChunkUpdate,
  type PlanetWorldInfo,
  validateChunkCoord
} from './chunk-stream';
import type { LiquidSurfaceSource } from './liquid-mesh';
import type { PlanetMeshWorld } from './mesh';
import type { VoxelCell, VoxelCoord } from './types';

export interface ReplicaChunk {
  readonly revision: number;
  readonly cells: DataView | null;
}
const emptySolid: VoxelCell = { materialId: 0, occupancy: 0, compaction: 0 };
const zero: VoxelCoord = [0, 0, 0];
const emptyLiquid = { amount: 0, flow: zero };

export interface ChunkChanges {
  readonly coord: VoxelCoord;
  readonly solid: boolean;
  readonly liquids: boolean;
}

/** A mesh job holds stable cell buffers while the next batch is received. */
export class PlanetChunkReplica {
  private readonly chunks = new Map<string, ReplicaChunk>();
  private sequence = 0;
  private tick = 0;
  private readonly stride: number;
  private readonly count: number;

  constructor(readonly info: PlanetWorldInfo) {
    this.stride = cellStride(info);
    this.count = info.chunkSize ** 3;
  }

  apply(batch: PlanetChunkBatch, interest?: ReadonlySet<string>) {
    const changed: ChunkChanges[] = [];
    const missing: VoxelCoord[] = [];
    if (batch.sequence <= this.sequence) return { changed, missing };
    if (
      !Number.isSafeInteger(batch.sequence) ||
      !Number.isSafeInteger(batch.tick) ||
      batch.tick < this.tick
    )
      throw new Error('Invalid chunk batch revision');

    const staged = new Map<string, ReplicaChunk>();
    for (const update of batch.updates) {
      validateChunkCoord(update.coord, this.info.chunkSize);
      const key = chunkKey(update.coord);
      if (interest && !interest.has(key)) continue;
      const old = staged.get(key) ?? this.chunks.get(key);
      if (!Number.isSafeInteger(update.revision) || update.revision < 0)
        throw new Error('Invalid chunk revision');
      if (old && update.revision <= old.revision) continue;
      if (update.kind === 'delta' && (!old || update.baseRevision !== old.revision)) {
        missing.push(update.coord);
        continue;
      }
      const cells = this.readUpdate(update, old?.cells);
      const next =
        cells && new DataView(cells.buffer as ArrayBuffer, cells.byteOffset, cells.byteLength);
      const changes = this.compare(old, next, update);
      staged.set(key, { revision: update.revision, cells: next });
      if (changes.solid || changes.liquids) changed.push(changes);
    }
    for (const [key, chunk] of staged) this.chunks.set(key, chunk);
    this.sequence = batch.sequence;
    this.tick = batch.tick;
    return { changed, missing };
  }

  private readUpdate(
    update: PlanetChunkUpdate,
    old: DataView | null | undefined
  ): Uint8Array | null {
    if (update.kind === 'empty') return null;
    if (update.kind === 'snapshot') {
      if (update.cells.byteLength !== this.count * this.stride)
        throw new Error('Invalid chunk snapshot');
      return update.cells;
    }
    if (update.kind !== 'delta' || update.cells.byteLength !== update.indices.length * this.stride)
      throw new Error('Invalid chunk delta');
    const next = new Uint8Array(this.count * this.stride);
    if (old) next.set(new Uint8Array(old.buffer, old.byteOffset, old.byteLength));
    let previous = -1;
    for (let i = 0; i < update.indices.length; i++) {
      const index = update.indices[i]!;
      if (index >= this.count || index <= previous) throw new Error('Invalid chunk delta index');
      next.set(update.cells.subarray(i * this.stride, (i + 1) * this.stride), index * this.stride);
      previous = index;
    }
    return next;
  }

  private compare(
    old: ReplicaChunk | undefined,
    next: DataView | null,
    update: PlanetChunkUpdate
  ): ChunkChanges {
    let solid = !old,
      liquids = !old;
    if (old) {
      const count = update.kind === 'delta' ? update.indices.length : this.count;
      for (let i = 0; i < count && !(solid && liquids); i++) {
        const offset = (update.kind === 'delta' ? update.indices[i]! : i) * this.stride;
        for (let byte = 0; byte < this.stride; byte += 4) {
          if (
            (old.cells?.getUint32(offset + byte, true) ?? 0) ===
            (next?.getUint32(offset + byte, true) ?? 0)
          )
            continue;
          if (byte === 0) solid = true;
          else liquids = true;
        }
      }
    }
    return { coord: update.coord, solid, liquids };
  }

  chunkSnapshot(coord: VoxelCoord): PlanetChunkUpdate | undefined {
    const chunk = this.chunks.get(chunkKey(coord));
    if (!chunk) return undefined;
    const { revision, cells } = chunk;
    if (!cells) return { kind: 'empty', coord, revision };
    return {
      kind: 'snapshot',
      coord,
      revision,
      cells: new Uint8Array(cells.buffer, cells.byteOffset, cells.byteLength).slice()
    };
  }

  prune(interest: ReadonlySet<string>): void {
    for (const key of this.chunks.keys()) if (!interest.has(key)) this.chunks.delete(key);
  }

  snapshot() {
    return createReplicaSnapshot(this.info, this.tick, new Map(this.chunks));
  }
}

export function createReplicaSnapshot(
  info: PlanetWorldInfo,
  revision: number,
  chunks: ReadonlyMap<string, ReplicaChunk>
) {
  const stride = cellStride(info);
  const size = info.chunkSize;
  const chunkAt = (coord: VoxelCoord, read?: (key: string) => void) => {
    if (!containsChunk(info, coord)) return undefined;
    const key = chunkKey(coord);
    const chunk = chunks.get(key);
    if (!chunk) throw new Error(`Chunk ${key} is not available for meshing`);
    read?.(key);
    return chunk.cells;
  };
  const at = ([x, y, z]: VoxelCoord, read?: (key: string) => void) => {
    const coord: VoxelCoord = [Math.floor(x / size), Math.floor(y / size), Math.floor(z / size)];
    const cells = chunkAt(coord, read);
    if (!cells) return undefined;
    const index = x - coord[0] * size + size * (y - coord[1] * size + size * (z - coord[2] * size));
    return { cells, offset: index * stride };
  };
  return {
    revision,
    chunks,
    has: (coord: VoxelCoord) => !containsChunk(info, coord) || chunks.has(chunkKey(coord)),
    world(read?: (key: string) => void): PlanetMeshWorld {
      return {
        cellSize: info.cellSize,
        chunkSize: size,
        revision,
        sampleCell(position) {
          const cell = at(position, read);
          if (!cell) return emptySolid;
          const { cells, offset } = cell;
          return {
            materialId: cells.getUint16(offset, true),
            occupancy: cells.getUint8(offset + 2),
            compaction: cells.getUint8(offset + 3)
          };
        }
      };
    },
    liquid(
      world: PlanetMeshWorld,
      phase: 0 | 1,
      read?: (key: string) => void
    ): LiquidSurfaceSource<PlanetMeshWorld> {
      return {
        world,
        gravity: info.gravity,
        maxFlow: info.maxFlow,
        scanFreeLiquid(min, max) {
          const lower: [number, number, number] = [Infinity, Infinity, Infinity];
          const upper: [number, number, number] = [-Infinity, -Infinity, -Infinity];
          let maxAmount = 0;
          if (phase >= info.phases) return;
          for (let cz = Math.floor(min[2] / size); cz <= Math.floor(max[2] / size); cz++)
            for (let cy = Math.floor(min[1] / size); cy <= Math.floor(max[1] / size); cy++)
              for (let cx = Math.floor(min[0] / size); cx <= Math.floor(max[0] / size); cx++) {
                const cells = chunkAt([cx, cy, cz], read);
                if (!cells) continue;
                const ox = cx * size,
                  oy = cy * size,
                  oz = cz * size;
                const x0 = Math.max(min[0], ox),
                  x1 = Math.min(max[0], ox + size - 1);
                const y0 = Math.max(min[1], oy),
                  y1 = Math.min(max[1], oy + size - 1);
                const z0 = Math.max(min[2], oz),
                  z1 = Math.min(max[2], oz + size - 1);
                for (let z = z0; z <= z1; z++)
                  for (let y = y0; y <= y1; y++) {
                    let offset =
                      (x0 - ox + size * (y - oy + size * (z - oz))) * stride + 4 + phase * 20;
                    for (let x = x0; x <= x1; x++, offset += stride) {
                      const amount = cells.getFloat64(offset, true);
                      if (amount <= 0) continue;
                      if (amount > maxAmount) maxAmount = amount;
                      lower[0] = Math.min(lower[0], x);
                      lower[1] = Math.min(lower[1], y);
                      lower[2] = Math.min(lower[2], z);
                      upper[0] = Math.max(upper[0], x);
                      upper[1] = Math.max(upper[1], y);
                      upper[2] = Math.max(upper[2], z);
                    }
                  }
              }
          if (maxAmount > 0) return { min: lower, max: upper, maxAmount };
        },
        getCell(position) {
          const cell = at(position, read);
          if (!cell || phase >= info.phases) return emptyLiquid;
          const { cells } = cell;
          const offset = cell.offset + 4 + phase * 20;
          const amount = cells.getFloat64(offset, true);
          return {
            amount,
            flow: [
              cells.getFloat32(offset + 8, true),
              cells.getFloat32(offset + 12, true),
              cells.getFloat32(offset + 16, true)
            ]
          };
        }
      };
    }
  };
}

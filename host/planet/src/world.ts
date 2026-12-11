import { MaterialRegistry } from './materials';
import type { ChunkSnapshot, VoxelCell, VoxelCoord, VoxelGenerator } from './types';
import { finite, integer } from './validation';

export interface VoxelWorldOptions {
  readonly materials: MaterialRegistry;
  readonly generator: VoxelGenerator;
  readonly cellSize?: number;
  readonly chunkSize?: number;
  /** Maximum resident chunks, including unedited generated chunks. */
  readonly maxChunks: number;
}

interface Chunk {
  readonly coord: VoxelCoord;
  readonly materials: Uint16Array;
  readonly occupancy: Uint8Array;
  readonly compaction: Uint8Array;
  /** Cells containing granular material with a nonzero relaxation rate. */
  readonly granular: Set<number>;
  revision: number;
  edited: boolean;
  pins: number;
}

const key = ([x, y, z]: VoxelCoord) => `${x},${y},${z}`;

/** Local, in-memory solid voxel state. No automatic eviction or persistence. */
export class VoxelWorld {
  readonly cellSize: number;
  readonly chunkSize: number;
  readonly maxChunks: number;
  readonly materials: MaterialRegistry;
  private readonly generator: VoxelGenerator;
  private readonly chunks = new Map<string, Chunk>();
  private readonly dirty = new Map<string, VoxelCoord>();
  private disposed = false;
  private revisionValue = 0;
  private solidGuard?: (position: VoxelCoord, cell: VoxelCell) => void;
  private guardEpoch = 0;

  constructor(options: VoxelWorldOptions) {
    this.cellSize = options.cellSize ?? 1;
    this.chunkSize = options.chunkSize ?? 16;
    this.maxChunks = options.maxChunks;
    finite(this.cellSize, 'cellSize', Number.MIN_VALUE);
    integer(this.chunkSize, 'chunkSize', 1, 128);
    integer(this.maxChunks, 'maxChunks', 1, Number.MAX_SAFE_INTEGER);
    if (!(options.materials instanceof MaterialRegistry))
      throw new TypeError('Invalid material registry');
    if (!options.generator.version || typeof options.generator.sample !== 'function')
      throw new TypeError('Invalid generator');
    this.materials = options.materials;
    this.generator = options.generator;
  }

  get revision(): number {
    this.assertOpen();
    return this.revisionValue;
  }
  /** @internal Revision of solid contents in a resident chunk; generated absence is revision zero. */
  solidRevision(coord: VoxelCoord): number {
    this.assertOpen();
    this.validateCoord(coord);
    return this.chunks.get(key(coord))?.revision ?? 0;
  }
  get residentChunks(): number {
    this.assertOpen();
    return this.chunks.size;
  }
  /** Resident cell buffers only; excludes snapshots, temporary arrays and JS object overhead. */
  get residentBytes(): number {
    this.assertOpen();
    return this.chunks.size * this.chunkSize ** 3 * 4;
  }

  /** Register a single liquid owner that can reject solid edits violating capacity. */
  attachSolidGuard(guard: (position: VoxelCoord, cell: VoxelCell) => void): () => void {
    this.assertOpen();
    if (this.solidGuard) throw new Error('A liquid owner is already attached');
    this.solidGuard = guard;
    this.guardEpoch++;
    return () => {
      if (this.solidGuard === guard) {
        this.solidGuard = undefined;
        this.guardEpoch++;
      }
    };
  }

  /** Invalidate state snapshots without marking solid meshes dirty. */
  markStateChanged(): void {
    this.assertOpen();
    if (this.revisionValue >= Number.MAX_SAFE_INTEGER) throw new Error('World revisions exhausted');
    this.revisionValue++;
  }

  private assertOpen(): void {
    if (this.disposed) throw new Error('VoxelWorld is disposed');
  }

  private validateCoord(coord: VoxelCoord): void {
    if (coord.length !== 3) throw new RangeError('Expected three coordinates');
    for (const n of coord)
      integer(n, 'coordinate', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  }

  private locate(position: VoxelCoord): { coord: VoxelCoord; index: number; local: VoxelCoord } {
    this.validateCoord(position);
    const size = this.chunkSize;
    const coord = position.map((n) => Math.floor(n / size)) as unknown as VoxelCoord;
    const local = position.map((n, i) => n - coord[i]! * size) as unknown as VoxelCoord;
    return { coord, local, index: local[0] + size * (local[1] + size * local[2]) };
  }

  private validateCell(cell: VoxelCell): void {
    integer(cell.materialId, 'materialId', 0, 65535);
    integer(cell.occupancy, 'occupancy', 0, 255);
    integer(cell.compaction, 'compaction', 0, 255);
    if (cell.occupancy === 0) {
      if (cell.materialId !== 0 || cell.compaction !== 0)
        throw new Error('Empty cells must have zero material and compaction');
    } else {
      this.materials.get(cell.materialId);
    }
  }

  private getOrCreate(coord: VoxelCoord): Chunk {
    this.assertOpen();
    this.validateCoord(coord);
    const id = key(coord);
    const existing = this.chunks.get(id);
    if (existing) return existing;
    if (this.chunks.size >= this.maxChunks) throw new Error('VoxelWorld chunk limit reached');
    const size = this.chunkSize;
    for (const n of coord) {
      if (!Number.isSafeInteger(n * size) || !Number.isSafeInteger(n * size + size - 1))
        throw new RangeError('Chunk coordinate exceeds safe cell range');
    }
    const count = size ** 3;
    const chunk: Chunk = {
      coord: [...coord] as VoxelCoord,
      materials: new Uint16Array(count),
      occupancy: new Uint8Array(count),
      compaction: new Uint8Array(count),
      granular: new Set<number>(),
      revision: 0,
      edited: false,
      pins: 0
    };
    for (let z = 0; z < size; z++)
      for (let y = 0; y < size; y++)
        for (let x = 0; x < size; x++) {
          const index = x + size * (y + size * z);
          const sample = this.generator.sample(
            [coord[0] * size + x, coord[1] * size + y, coord[2] * size + z],
            this.cellSize
          );
          this.validateCell(sample);
          chunk.materials[index] = sample.materialId;
          chunk.occupancy[index] = sample.occupancy;
          chunk.compaction[index] = sample.compaction;
          if (
            sample.occupancy &&
            this.materials.hasGranular &&
            this.materials.get(sample.materialId).granular?.rate
          )
            chunk.granular.add(index);
        }
    this.chunks.set(id, chunk);
    this.invalidateNeighbors(coord, [0, 0, 0], [size - 1, size - 1, size - 1]);
    return chunk;
  }

  /** Invalidate the edited chunk and every resident chunk whose two-cell halo overlaps. */
  private invalidateNeighbors(coord: VoxelCoord, min: VoxelCoord, max: VoxelCoord): void {
    const ranges = min.map((n, axis) => [
      0,
      ...(n <= 1 ? [-1] : []),
      ...(max[axis]! >= this.chunkSize - 2 ? [1] : [])
    ]);
    for (const x of ranges[0]!)
      for (const y of ranges[1]!)
        for (const z of ranges[2]!) {
          const neighbor: VoxelCoord = [coord[0] + x, coord[1] + y, coord[2] + z];
          const found = this.chunks.get(key(neighbor));
          if (found) this.dirty.set(key(neighbor), found.coord);
        }
  }

  /** Generates a chunk if absent; returns copies that cannot mutate world state. */
  getChunk(coord: VoxelCoord): ChunkSnapshot {
    const c = this.getOrCreate(coord);
    return {
      coord: [...c.coord] as VoxelCoord,
      revision: c.revision,
      edited: c.edited,
      materials: c.materials.slice(),
      occupancy: c.occupancy.slice(),
      compaction: c.compaction.slice()
    };
  }
  /** @internal Snapshot granular cells, including player-created material. */
  granularIndices(coord: VoxelCoord): number[] {
    return [...this.getOrCreate(coord).granular];
  }

  private updateGranular(chunk: Chunk, index: number, cell: VoxelCell): void {
    if (
      cell.occupancy &&
      this.materials.hasGranular &&
      this.materials.get(cell.materialId).granular?.rate
    )
      chunk.granular.add(index);
    else chunk.granular.delete(index);
  }

  /** Keep a chunk resident until the returned, idempotent release function is called. */
  retainChunk(coord: VoxelCoord): () => void {
    const chunk = this.getOrCreate(coord);
    chunk.pins++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        chunk.pins--;
      }
    };
  }

  /** Discard only an unedited and unpinned generated chunk; it can later be regenerated. */
  releaseChunk(coord: VoxelCoord): boolean {
    this.assertOpen();
    this.validateCoord(coord);
    const id = key(coord);
    const chunk = this.chunks.get(id);
    if (!chunk) return false;
    if (chunk.edited || chunk.pins > 0) return false;
    this.invalidateNeighbors(
      coord,
      [0, 0, 0],
      [this.chunkSize - 1, this.chunkSize - 1, this.chunkSize - 1]
    );
    this.chunks.delete(id);
    this.dirty.delete(id);
    return true;
  }

  getCell(position: VoxelCoord): VoxelCell {
    const { coord, index } = this.locate(position);
    const c = this.getOrCreate(coord);
    return {
      materialId: c.materials[index]!,
      occupancy: c.occupancy[index]!,
      compaction: c.compaction[index]!
    };
  }

  /** Samples resident edits or the generator without allocating a neighboring chunk. */
  sampleCell(position: VoxelCoord): VoxelCell {
    this.assertOpen();
    const { coord, index } = this.locate(position);
    const c = this.chunks.get(key(coord));
    if (c)
      return {
        materialId: c.materials[index]!,
        occupancy: c.occupancy[index]!,
        compaction: c.compaction[index]!
      };
    const cell = this.generator.sample(position, this.cellSize);
    this.validateCell(cell);
    return { ...cell };
  }

  /** Check capacity guards without changing or allocating a cell. */
  allowsSolidChange(position: VoxelCoord, cell: VoxelCell): boolean {
    this.assertOpen();
    this.validateCell(cell);
    const current = this.sampleCell(position);
    if (current.materialId && cell.materialId && current.materialId !== cell.materialId)
      return false;
    try {
      this.solidGuard?.(position, cell);
      return true;
    } catch {
      return false;
    }
  }

  /** Replace a cell. A different material requires removing the existing solid first. */
  setCell(position: VoxelCoord, cell: VoxelCell): void {
    this.assertOpen();
    this.validateCell(cell);
    const { coord, index, local } = this.locate(position);
    this.solidGuard?.(position, cell);
    const c = this.getOrCreate(coord);
    const oldMaterial = c.materials[index]!;
    if (oldMaterial && cell.materialId && oldMaterial !== cell.materialId)
      throw new Error('Cannot replace a nonempty cell with a different material');
    if (
      oldMaterial === cell.materialId &&
      c.occupancy[index] === cell.occupancy &&
      c.compaction[index] === cell.compaction
    )
      return;
    this.markStateChanged();
    c.materials[index] = cell.materialId;
    c.occupancy[index] = cell.occupancy;
    c.compaction[index] = cell.compaction;
    this.updateGranular(c, index, cell);
    c.edited = true;
    c.revision = this.revisionValue;
    this.invalidateNeighbors(coord, local, local);
  }

  /** Prepare an atomic batch against resident chunks; commit fails if world state changed. */
  prepareSolidBatch(changes: readonly { position: VoxelCoord; cell: VoxelCell }[]): () => void {
    this.assertOpen();
    const revision = this.revisionValue,
      guardEpoch = this.guardEpoch;
    const seen = new Set<string>();
    const prepared = changes.map(({ position, cell }) => {
      this.validateCell(cell);
      const { coord, index, local } = this.locate(position),
        id = key(position);
      if (seen.has(id)) throw new Error('Duplicate solid batch cell');
      seen.add(id);
      const chunk = this.chunks.get(key(coord));
      if (!chunk) throw new Error('Solid batch requires resident chunks');
      const old = chunk.materials[index]!;
      if (old && cell.materialId && old !== cell.materialId)
        throw new Error('Cannot replace a nonempty cell with a different material');
      this.solidGuard?.(position, cell);
      return { chunk, index, local, coord, cell: { ...cell } };
    });
    let committed = false;
    return () => {
      this.assertOpen();
      if (
        committed ||
        revision !== this.revisionValue ||
        guardEpoch !== this.guardEpoch ||
        prepared.some((item) => this.chunks.get(key(item.coord)) !== item.chunk)
      )
        throw new Error('Stale solid batch');
      if (!prepared.length) {
        committed = true;
        return;
      }
      this.markStateChanged();
      for (const item of prepared) {
        item.chunk.materials[item.index] = item.cell.materialId;
        item.chunk.occupancy[item.index] = item.cell.occupancy;
        item.chunk.compaction[item.index] = item.cell.compaction;
        this.updateGranular(item.chunk, item.index, item.cell);
        item.chunk.edited = true;
        item.chunk.revision = this.revisionValue;
        this.invalidateNeighbors(item.coord, item.local, item.local);
      }
      committed = true;
    };
  }

  /** Add occupancy units without replacing a different material or clipping overflow. */
  addSolid(position: VoxelCoord, materialId: number, amount: number, compaction = 0): void {
    integer(amount, 'amount', 1, 255);
    integer(compaction, 'compaction', 0, 255);
    this.materials.get(materialId);
    const current = this.getCell(position);
    if (current.materialId !== 0 && current.materialId !== materialId)
      throw new Error('Cannot mix solid materials in a cell');
    if (current.occupancy + amount > 255) throw new RangeError('Cell occupancy exceeded');
    this.setCell(position, {
      materialId,
      occupancy: current.occupancy + amount,
      compaction: current.occupancy ? current.compaction : compaction
    });
  }

  /** Remove occupancy units. Requesting more than available is an error. */
  removeSolid(position: VoxelCoord, amount: number): void {
    integer(amount, 'amount', 1, 255);
    const current = this.getCell(position);
    if (amount > current.occupancy) throw new RangeError('Insufficient cell occupancy');
    const occupancy = current.occupancy - amount;
    this.setCell(
      position,
      occupancy ? { ...current, occupancy } : { materialId: 0, occupancy: 0, compaction: 0 }
    );
  }

  /** Returns and clears dirty coordinates; chunk revisions track edits, not neighbor invalidations. */
  takeDirtyChunks(): VoxelCoord[] {
    this.assertOpen();
    const result = [...this.dirty.values()].map((c) => [...c] as VoxelCoord);
    this.dirty.clear();
    return result;
  }

  dispose(): void {
    if (this.disposed) return;
    this.chunks.clear();
    this.dirty.clear();
    this.solidGuard = undefined;
    this.disposed = true;
  }
}

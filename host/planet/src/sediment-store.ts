import type { VoxelCoord } from './types';
import { VoxelWorld } from './world';

interface Chunk {
  readonly coord: VoxelCoord;
  readonly fields: Map<number, Float64Array>;
  readonly occupied: Set<number>;
  readonly counts: Map<number, number>;
  readonly release: () => void;
}
type Staged = {
  coord: VoxelCoord;
  fields: Map<number, Float64Array>;
  occupied: Set<number>;
  counts: Map<number, number>;
  original?: Chunk;
  release?: () => void;
};
const keys = new WeakMap<VoxelCoord, { x: number; y: number; z: number; value: string }>();
const key = (coord: VoxelCoord) => {
  const cached = keys.get(coord);
  if (cached && cached.x === coord[0] && cached.y === coord[1] && cached.z === coord[2])
    return cached.value;
  const value = coord.join(',');
  keys.set(coord, { x: coord[0], y: coord[1], z: coord[2], value });
  return value;
};

/** Sparse per-material suspended inventories; internal transactions own all new pins. */
export class SedimentStore {
  private readonly chunks = new Map<string, Chunk>();
  constructor(
    readonly world: VoxelWorld,
    readonly maxMaterials: number,
    readonly maxPerCell: number
  ) {}
  find(coord: VoxelCoord): ReadonlyMap<number, Float64Array> | undefined {
    return this.chunks.get(key(coord))?.fields;
  }
  occupied(coord: VoxelCoord): ReadonlySet<number> | undefined {
    return this.chunks.get(key(coord))?.occupied;
  }
  begin(): SedimentTransaction {
    return new SedimentTransaction(this);
  }
  stage(coord: VoxelCoord): Staged {
    const original = this.chunks.get(key(coord));
    if (original)
      return {
        coord: original.coord,
        original,
        fields: new Map([...original.fields].map(([id, values]) => [id, values.slice()])),
        occupied: new Set(original.occupied),
        counts: new Map(original.counts)
      };
    return {
      coord: [...coord] as VoxelCoord,
      fields: new Map(),
      occupied: new Set(),
      counts: new Map(),
      release: this.world.retainChunk(coord)
    };
  }
  publish(staged: Staged): void {
    const id = key(staged.coord);
    for (const material of staged.fields.keys())
      if (!staged.counts.get(material)) {
        staged.fields.delete(material);
        staged.counts.delete(material);
      }
    if (!staged.fields.size) {
      if (staged.original) {
        this.chunks.delete(id);
        staged.original.release();
      } else staged.release!();
    } else if (staged.original) {
      this.chunks.set(id, {
        ...staged.original,
        fields: staged.fields,
        occupied: staged.occupied,
        counts: staged.counts
      });
    } else {
      this.chunks.set(id, {
        coord: staged.coord,
        fields: staged.fields,
        occupied: staged.occupied,
        counts: staged.counts,
        release: staged.release!
      });
    }
  }
  totals(): Map<number, number> {
    const totals = new Map<number, number>();
    for (const chunk of this.chunks.values())
      for (const [id, values] of chunk.fields)
        for (const value of values) totals.set(id, (totals.get(id) ?? 0) + value);
    return totals;
  }
  get residentBytes(): number {
    let bytes = 0;
    for (const chunk of this.chunks.values())
      for (const values of chunk.fields.values()) bytes += values.byteLength;
    return bytes;
  }
  dispose(): void {
    for (const chunk of this.chunks.values()) chunk.release();
    this.chunks.clear();
  }
}

export class SedimentTransaction {
  private readonly staged = new Map<string, Staged>();
  private done = false;
  constructor(private readonly store: SedimentStore) {}
  private chunk(coord: VoxelCoord): Staged {
    if (this.done) throw new Error('Sediment transaction already closed');
    const id = key(coord);
    let chunk = this.staged.get(id);
    if (!chunk) {
      chunk = this.store.stage(coord);
      this.staged.set(id, chunk);
    }
    return chunk;
  }
  get(coord: VoxelCoord, index: number, material: number): number {
    return (
      this.staged.get(key(coord))?.fields.get(material)?.[index] ??
      this.store.find(coord)?.get(material)?.[index] ??
      0
    );
  }
  fields(coord: VoxelCoord): ReadonlyMap<number, Float64Array> | undefined {
    return this.staged.get(key(coord))?.fields ?? this.store.find(coord);
  }
  occupied(coord: VoxelCoord): ReadonlySet<number> | undefined {
    return this.staged.get(key(coord))?.occupied ?? this.store.occupied(coord);
  }
  add(coord: VoxelCoord, index: number, material: number, amount: number): void {
    if (!Number.isFinite(amount) || amount < 0) throw new Error('Invalid sediment amount');
    if (!amount) return;
    const chunk = this.chunk(coord);
    let field = chunk.fields.get(material);
    if (!field) {
      if (chunk.fields.size >= this.store.maxMaterials)
        throw new Error('Sediment material limit reached');
      field = new Float64Array(this.store.world.chunkSize ** 3);
      chunk.fields.set(material, field);
    }
    const next = field[index]! + amount;
    if (!Number.isFinite(next) || next > this.store.maxPerCell || next === field[index])
      throw new Error('Sediment capacity or precision exceeded');
    if (!field[index]) chunk.counts.set(material, (chunk.counts.get(material) ?? 0) + 1);
    field[index] = next;
    chunk.occupied.add(index);
  }
  remove(coord: VoxelCoord, index: number, material: number, amount: number): void {
    if (!Number.isFinite(amount) || amount < 0) throw new Error('Invalid sediment amount');
    if (!amount) return;
    const chunk = this.chunk(coord),
      field = chunk.fields.get(material);
    if (!field || amount > field[index]!) throw new Error('Insufficient sediment');
    const next = field[index]! - amount;
    if (next === field[index]) throw new Error('Sediment precision exceeded');
    field[index] = next;
    if (next === 0) {
      chunk.counts.set(material, chunk.counts.get(material)! - 1);
      if (![...chunk.fields.values()].some((values) => values[index])) chunk.occupied.delete(index);
    }
  }
  commit(): void {
    if (this.done) throw new Error('Sediment transaction already closed');
    for (const chunk of this.staged.values()) this.store.publish(chunk);
    this.done = true;
  }
  rollback(): void {
    if (this.done) return;
    for (const chunk of this.staged.values()) if (!chunk.original) chunk.release!();
    this.done = true;
  }
}

/** Snapshot cells with any staged or existing component inventory. */
export function occupiedComponentIndices(
  transaction: SedimentTransaction,
  regions: readonly VoxelCoord[],
  count: number
): number[] {
  const result: number[] = [];
  for (let r = 0; r < regions.length; r++) {
    const occupied = transaction.occupied(regions[r]!);
    if (occupied) for (const i of occupied) result.push(r * count + i);
  }
  return result.sort((a, b) => a - b);
}

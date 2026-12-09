import { copyGravity } from './liquid-gravity';
import type {
  LiquidCell,
  LiquidGravity,
  LiquidOptions,
  LiquidStats,
  PoreCell
} from './liquid-types';
import { runLiquidStep } from './liquid-step';
import { poreProperties } from './liquid-pore';
import type {
  LiquidPhaseTransport,
  LiquidTransfer,
  LiquidTransport,
  PorousTransport,
  PreparedTransport
} from './liquid-transport';
import { PlanetScheduler, type RegionStepLease } from './scheduler';
import type { VoxelCoord } from './types';
import { finite, integer } from './validation';
import { VoxelWorld } from './world';

interface LiquidChunk {
  readonly coord: VoxelCoord;
  readonly amount: Float64Array;
  readonly flow: Float32Array;
  /** Indices with free or pore liquid; maintained on committed changes. */
  readonly active: Set<number>;
  surfaceRevision: number;
  pore?: Float64Array;
  readonly release: () => void;
}
const key = (coord: VoxelCoord) => coord.join(',');

/** One gameplay liquid phase, in memory, using cell volume fractions. */
export class LiquidSimulation {
  readonly stepSeconds: number;
  readonly gravity: LiquidGravity;
  readonly mobility: number;
  readonly viscosity: number;
  readonly gravityScale: number;
  readonly maxFlow: number;
  readonly flowEpsilon: number;
  readonly minTransfer: number;
  readonly maxCellsPerStep: number;
  readonly maxCachedFaces: number;
  private readonly chunks = new Map<string, LiquidChunk>();
  private readonly detachGuard: () => void;
  private disposed = false;
  private sourceTotal = 0;
  private sinkTotal = 0;
  private activeCells = 0;
  private candidateCells = 0;
  private lastStepMs = 0;
  private lastTemporaryBytes = 0;
  private readonly transports = new Map<string, LiquidTransport>();
  private phase?: LiquidPhaseTransport;
  private phaseSink = false;

  constructor(
    readonly world: VoxelWorld,
    options: LiquidOptions
  ) {
    this.stepSeconds = options.stepSeconds;
    this.gravity = copyGravity(options.gravity);
    this.mobility = options.mobility ?? 1;
    this.viscosity = options.viscosity ?? 1;
    this.gravityScale = options.gravityScale ?? 1;
    this.maxFlow = options.maxFlow ?? 1;
    this.flowEpsilon = options.flowEpsilon ?? 1e-7;
    this.minTransfer = options.minTransfer ?? 0;
    this.maxCellsPerStep = options.maxCellsPerStep ?? 131072;
    this.maxCachedFaces = options.maxCachedFaces ?? 65536;
    finite(this.stepSeconds, 'stepSeconds', Number.MIN_VALUE);
    finite(this.mobility, 'mobility', 0);
    finite(this.viscosity, 'viscosity', Number.MIN_VALUE);
    finite(this.gravityScale, 'gravityScale', 0);
    finite(this.maxFlow, 'maxFlow', Number.MIN_VALUE, 3.4028234663852886e38);
    finite(this.flowEpsilon, 'flowEpsilon', 0, this.maxFlow);
    finite(this.minTransfer, 'minTransfer', 0, 1);
    integer(this.maxCellsPerStep, 'maxCellsPerStep', 1, 16_777_216);
    integer(this.maxCachedFaces, 'maxCachedFaces', 0, 1_048_576);
    this.detachGuard = world.attachSolidGuard((position, cell) => {
      if (this.getCell(position).amount > 1 - cell.occupancy / 255)
        throw new Error('Solid edit would exceed liquid capacity');
      const { coord, index } = this.locate(position);
      const pore = this.chunks.get(key(coord))?.pore?.[index] ?? 0;
      if (pore > poreProperties(world, cell).capacity)
        throw new Error('Solid edit would exceed pore capacity');
      for (const transport of this.transports.values()) transport.validateSolid?.(position, cell);
    });
  }
  private check(): void {
    if (this.disposed) throw new Error('LiquidSimulation is disposed');
  }
  private validateChunkCoord(coord: VoxelCoord): void {
    if (coord.length !== 3) throw new RangeError('Expected three coordinates');
    for (const value of coord)
      integer(value, 'chunk coordinate', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  }
  /** @internal Attach one conservative suspended-material transport. */
  attachSedimentTransport(transport: LiquidTransport): () => void {
    return this.attachTransport('sediment', transport);
  }
  /** @internal Attach solute transport alongside sediment transport. */
  attachSoluteTransport(transport: LiquidTransport): () => void {
    if (transport.phase === 'secondary' && !this.phase)
      throw new Error('Secondary solvent requires immiscible liquid');
    return this.attachTransport(`solute:${transport.phase ?? 'primary'}`, transport);
  }
  /** @internal A phase transport owns the composition of the bulk liquid. */
  attachPhaseTransport(phase: LiquidPhaseTransport): () => void {
    this.check();
    if (this.phase) throw new Error('A liquid phase transport is already attached');
    this.phase = phase;
    return () => {
      if (this.transports.has('solute:secondary'))
        throw new Error('Dispose secondary solute before liquid phases');
      if (this.phase === phase) this.phase = undefined;
    };
  }
  /** Read the primary solvent volume, excluding the secondary phase. */
  getPrimaryAmount(position: VoxelCoord, pore = false): number {
    const total = pore ? this.getPoreCell(position).amount : this.getCell(position).amount;
    return total - (this.phase?.secondaryAmount(position, pore) ?? 0);
  }
  getPrimaryCell(position: VoxelCoord): LiquidCell {
    const cell = this.getCell(position);
    return {
      amount: cell.amount - (this.phase?.secondaryAmount(position, false) ?? 0),
      flow: this.phase?.primaryFlow(position) ?? cell.flow
    };
  }
  get hasImmisciblePhase(): boolean {
    this.check();
    return !!this.phase;
  }
  getSecondaryAmount(position: VoxelCoord, pore = false): number {
    this.check();
    return this.phase?.secondaryAmount(position, pore) ?? 0;
  }
  /** Effective viscosity for porous flow; a volume-weighted gameplay approximation. */
  getPhaseViscosity(position: VoxelCoord, pore = false): number {
    const total = pore ? this.getPoreCell(position).amount : this.getCell(position).amount;
    if (!total || !this.phase) return this.viscosity;
    const fraction = this.phase.secondaryAmount(position, pore) / total;
    return (1 - fraction) * this.viscosity + fraction * this.phase.secondaryViscosity;
  }
  /** @internal Remove a secondary phase after its inventory has been staged. */
  removeSecondaryLiquid(
    owner: LiquidPhaseTransport,
    position: VoxelCoord,
    amount: number,
    pore: boolean
  ): void {
    if (this.phase !== owner) throw new Error('Invalid phase owner');
    this.phaseSink = true;
    try {
      if (pore) this.removePoreLiquid(position, amount);
      else this.removeLiquid(position, amount);
    } finally {
      this.phaseSink = false;
    }
  }
  /** @internal Stage the primary-carried components for a phase exchange. */
  preparePrimaryTransport(
    regions: readonly VoxelCoord[],
    initial: Float64Array,
    transfers: readonly LiquidTransfer[],
    porous?: PorousTransport,
    secondaryInitial?: Float64Array,
    secondaryTransfers?: readonly LiquidTransfer[],
    secondaryPorous?: PorousTransport
  ): PreparedTransport {
    const staged: PreparedTransport[] = [];
    try {
      for (const transport of this.transports.values()) {
        if (transport.phase === 'secondary') {
          if (!secondaryInitial || !secondaryTransfers)
            throw new Error('Secondary phase transport missing');
          staged.push(
            transport.prepare(regions, secondaryInitial, secondaryTransfers, secondaryPorous)
          );
        } else staged.push(transport.prepare(regions, initial, transfers, porous));
      }
      return {
        commit: () => {
          for (const item of staged) item.commit();
        },
        rollback: () => {
          for (const item of staged) item.rollback();
        }
      };
    } catch (error) {
      for (const item of staged) item.rollback();
      throw error;
    }
  }
  private attachTransport(name: string, transport: LiquidTransport): () => void {
    this.check();
    if (this.transports.has(name)) throw new Error(`A ${name} transport is already attached`);
    this.transports.set(name, transport);
    return () => {
      if (this.transports.get(name) === transport) this.transports.delete(name);
    };
  }
  private locate(position: VoxelCoord): { coord: VoxelCoord; index: number } {
    if (position.length !== 3) throw new RangeError('Expected three coordinates');
    for (const n of position)
      integer(n, 'coordinate', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    const s = this.world.chunkSize;
    const c = position.map((n) => Math.floor(n / s)) as unknown as VoxelCoord;
    const p = position.map((n, axis) => n - c[axis]! * s);
    return { coord: c, index: p[0]! + s * (p[1]! + s * p[2]!) };
  }
  /** Internal ownership is retained until an empty chunk is explicitly released. */
  private ensureChunk(coord: VoxelCoord): LiquidChunk {
    this.check();
    const id = key(coord),
      existing = this.chunks.get(id);
    if (existing) return existing;
    const release = this.world.retainChunk(coord);
    try {
      const count = this.world.chunkSize ** 3;
      const chunk = {
        coord: [...coord] as VoxelCoord,
        amount: new Float64Array(count),
        flow: new Float32Array(count * 3),
        active: new Set<number>(),
        surfaceRevision: 0,
        release
      };
      this.chunks.set(id, chunk);
      return chunk;
    } catch (error) {
      release();
      throw error;
    }
  }
  getCell(position: VoxelCoord): LiquidCell {
    this.check();
    const { coord, index } = this.locate(position),
      chunk = this.chunks.get(key(coord));
    return {
      amount: chunk?.amount[index] ?? 0,
      flow: chunk
        ? [chunk.flow[index * 3]!, chunk.flow[index * 3 + 1]!, chunk.flow[index * 3 + 2]!]
        : [0, 0, 0]
    };
  }
  /** @internal Isolated snapshots for region simulation; missing chunks contain no liquid. */
  snapshotAmounts(coord: VoxelCoord): { free?: Float64Array; pore?: Float64Array } {
    this.check();
    this.validateChunkCoord(coord);
    const chunk = this.chunks.get(key(coord));
    return { free: chunk?.amount.slice(), pore: chunk?.pore?.slice() };
  }
  /** @internal Copy indices of cells containing free liquid. */
  activeFreeIndices(coord: VoxelCoord): number[] {
    this.check();
    this.validateChunkCoord(coord);
    const chunk = this.chunks.get(key(coord));
    return chunk ? [...chunk.active].filter((index) => !!chunk.amount[index]) : [];
  }
  /** @internal Check whether a cell box contains enough free liquid to produce a surface. */
  hasFreeLiquidInBox(min: VoxelCoord, max: VoxelCoord, minimumAmount: number): boolean {
    this.check();
    this.validateChunkCoord(min);
    this.validateChunkCoord(max);
    const size = this.world.chunkSize;
    const lo = min.map((n) => Math.floor(n / size)),
      hi = max.map((n) => Math.floor(n / size));
    for (let z = lo[2]!; z <= hi[2]!; z++)
      for (let y = lo[1]!; y <= hi[1]!; y++)
        for (let x = lo[0]!; x <= hi[0]!; x++) {
          const chunk = this.chunks.get(key([x, y, z]));
          if (!chunk) continue;
          for (const index of chunk.active) {
            const amount = chunk.amount[index]!;
            if (!amount || amount < minimumAmount) continue;
            const cx = x * size + (index % size);
            const cy = y * size + (Math.floor(index / size) % size);
            const cz = z * size + Math.floor(index / (size * size));
            if (
              cx >= min[0] &&
              cx <= max[0] &&
              cy >= min[1] &&
              cy <= max[1] &&
              cz >= min[2] &&
              cz <= max[2]
            )
              return true;
          }
        }
    return false;
  }
  /** @internal Revision of free-liquid amounts and flow in a chunk. */
  freeSurfaceRevision(coord: VoxelCoord): number {
    this.check();
    this.validateChunkCoord(coord);
    return this.chunks.get(key(coord))?.surfaceRevision ?? 0;
  }
  /** @internal Copy indices containing free or pore liquid. */
  activeIndices(coord: VoxelCoord): number[] {
    this.check();
    this.validateChunkCoord(coord);
    return [...(this.chunks.get(key(coord))?.active ?? [])];
  }
  /** Read pore inventory and effective properties at the current solid state. */
  getPoreCell(position: VoxelCoord): PoreCell {
    this.check();
    const { coord, index } = this.locate(position);
    const amount = this.chunks.get(key(coord))?.pore?.[index] ?? 0;
    const { capacity, permeability } = poreProperties(this.world, this.world.sampleCell(position));
    return { amount, capacity, permeability, saturation: capacity ? amount / capacity : 0 };
  }
  /** Explicit injection into pore space; does not bypass capacity. */
  addPoreLiquid(position: VoxelCoord, amount: number): void {
    this.check();
    finite(amount, 'amount', Number.MIN_VALUE);
    const { coord, index } = this.locate(position);
    const current = this.chunks.get(key(coord))?.pore?.[index] ?? 0;
    const next = current + amount;
    const capacity = poreProperties(this.world, this.world.sampleCell(position)).capacity;
    if (!Number.isFinite(next) || next > capacity || next === current)
      throw new RangeError('Pore source exceeds capacity or precision');
    if (!Number.isFinite(this.sourceTotal + amount)) throw new RangeError('Source total overflow');
    if (this.world.revision >= Number.MAX_SAFE_INTEGER)
      throw new Error('World revisions exhausted');
    const existed = this.chunks.has(key(coord));
    const chunk = this.ensureChunk(coord);
    try {
      chunk.pore ??= new Float64Array(this.world.chunkSize ** 3);
    } catch (error) {
      if (!existed) this.releaseEmptyChunk(coord);
      throw error;
    }
    this.world.markStateChanged();
    chunk.pore[index] = next;
    chunk.active.add(index);
    this.sourceTotal += amount;
  }
  /** Explicit sink from pore space. */
  removePoreLiquid(position: VoxelCoord, amount: number): void {
    this.check();
    finite(amount, 'amount', Number.MIN_VALUE);
    const { coord, index } = this.locate(position),
      chunk = this.chunks.get(key(coord)),
      pore = chunk?.pore;
    if (!pore || amount > pore[index]!) throw new RangeError('Insufficient pore liquid');
    if (!this.phaseSink && amount > this.getPrimaryAmount(position, true))
      throw new RangeError('Insufficient primary pore liquid');
    const next = pore[index]! - amount;
    if (next === pore[index] || !Number.isFinite(this.sinkTotal + amount))
      throw new RangeError('Pore sink exceeds precision');
    this.world.markStateChanged();
    pore[index] = next;
    if (next === 0 && chunk!.amount[index] === 0) chunk!.active.delete(index);
    this.sinkTotal += amount;
  }
  /** Explicit source; rejected instead of clipped when the cell is full. */
  addLiquid(position: VoxelCoord, amount: number): void {
    this.check();
    finite(amount, 'amount', Number.MIN_VALUE);
    const { coord, index } = this.locate(position);
    const current = this.chunks.get(key(coord))?.amount[index] ?? 0;
    const next = current + amount;
    const capacity = 1 - this.world.sampleCell(position).occupancy / 255;
    if (!Number.isFinite(next) || next > capacity || next === current)
      throw new RangeError('Liquid source exceeds capacity or precision');
    if (!Number.isFinite(this.sourceTotal + amount)) throw new RangeError('Source total overflow');
    if (this.world.revision >= Number.MAX_SAFE_INTEGER)
      throw new Error('World revisions exhausted');
    const chunk = this.ensureChunk(coord);
    this.world.markStateChanged();
    chunk.amount[index] = next;
    chunk.surfaceRevision = this.world.revision;
    chunk.active.add(index);
    this.sourceTotal += amount;
  }
  /** Explicit sink; rejected instead of clipped when insufficient liquid is present. */
  removeLiquid(position: VoxelCoord, amount: number): void {
    this.check();
    finite(amount, 'amount', Number.MIN_VALUE);
    const { coord, index } = this.locate(position),
      chunk = this.chunks.get(key(coord));
    if (!chunk || amount > chunk.amount[index]!) throw new RangeError('Insufficient liquid');
    if (!this.phaseSink && amount > this.getPrimaryAmount(position))
      throw new RangeError('Insufficient primary liquid');
    const next = chunk.amount[index]! - amount;
    if (next === chunk.amount[index] || !Number.isFinite(this.sinkTotal + amount))
      throw new RangeError('Liquid sink exceeds precision');
    this.world.markStateChanged();
    chunk.amount[index] = next;
    chunk.surfaceRevision = this.world.revision;
    if (next === 0 && !chunk.pore?.[index]) chunk.active.delete(index);
    this.sinkTotal += amount;
    if (next === 0) chunk.flow.fill(0, index * 3, index * 3 + 3);
  }
  releaseEmptyChunk(coord: VoxelCoord): boolean {
    this.check();
    this.validateChunkCoord(coord);
    const id = key(coord),
      chunk = this.chunks.get(id);
    if (!chunk || chunk.amount.some((n) => n !== 0) || chunk.pore?.some((n) => n !== 0))
      return false;
    this.chunks.delete(id);
    chunk.release();
    return true;
  }
  /** Atomically step all leased regions. Other regions are closed boundaries for this step. */
  step(scheduler: PlanetScheduler, lease: RegionStepLease): boolean {
    this.check();
    if (scheduler.world !== this.world) throw new Error('Scheduler belongs to a different world');
    return runLiquidStep(this, scheduler, lease, {
      find: (coord) => this.chunks.get(key(coord)),
      create: (coord) => this.ensureChunk(coord),
      createPore: (coord) => {
        const c = this.ensureChunk(coord);
        c.pore ??= new Float64Array(this.world.chunkSize ** 3);
        return c.pore;
      },
      removeEmptyPore: (coord) => {
        const c = this.chunks.get(key(coord));
        if (c?.pore && !c.pore.some((n) => n !== 0)) c.pore = undefined;
      },
      releaseEmpty: (coord) => this.releaseEmptyChunk(coord),
      transports: [...this.transports.values()],
      phase: this.phase,
      record: (cells, candidates, ms, bytes) => {
        this.activeCells = cells;
        this.candidateCells = candidates;
        this.lastStepMs = ms;
        this.lastTemporaryBytes = bytes;
      }
    });
  }
  stats(scheduler?: PlanetScheduler): LiquidStats {
    this.check();
    if (scheduler && scheduler.world !== this.world)
      throw new Error('Scheduler belongs to a different world');
    let freeLiquid = 0,
      poreLiquid = 0,
      wetFreeCells = 0,
      wetPoreCells = 0,
      residentBytes = 0;
    for (const chunk of this.chunks.values()) {
      for (const amount of chunk.amount) {
        freeLiquid += amount;
        if (amount > 0) wetFreeCells++;
      }
      if (chunk.pore)
        for (const amount of chunk.pore) {
          poreLiquid += amount;
          if (amount > 0) wetPoreCells++;
        }
      residentBytes +=
        chunk.amount.byteLength + chunk.flow.byteLength + (chunk.pore?.byteLength ?? 0);
    }
    return {
      liquidChunks: this.chunks.size,
      residentBytes,
      activeCells: this.activeCells,
      candidateCells: this.candidateCells,
      wetFreeCells,
      wetPoreCells,
      lastStepMs: this.lastStepMs,
      lastTemporaryBytes: this.lastTemporaryBytes,
      pendingJobs: scheduler?.pendingCount ?? 0,
      sourceTotal: this.sourceTotal,
      sinkTotal: this.sinkTotal,
      totalLiquid: freeLiquid + poreLiquid,
      freeLiquid,
      poreLiquid
    };
  }
  dispose(options: { discard?: boolean } = {}): void {
    if (this.disposed) return;
    if (this.transports.size || this.phase)
      throw new Error('Dispose sediment transport and solute transport before liquid');
    if (!options.discard && this.stats().totalLiquid !== 0)
      throw new Error('Liquid remains; drain it or explicitly discard it');
    for (const chunk of this.chunks.values()) chunk.release();
    this.chunks.clear();
    this.detachGuard();
    this.disposed = true;
  }
}

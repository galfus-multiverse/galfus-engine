import { LiquidSimulation } from './liquid';
import { prepareSedimentTransport } from './sediment-transport';
import { SedimentStore } from './sediment-store';
import { runSedimentStep } from './sediment-step';
import { PlanetScheduler, type RegionStepLease } from './scheduler';
import type { VoxelCoord } from './types';
import { finite, integer } from './validation';

export interface SedimentOptions {
  readonly maxMaterialsPerChunk?: number;
  readonly maxMassPerCell?: number;
  readonly maxCellsPerStep?: number;
  readonly maxDebtEntries?: number;
}

/** Suspended solid mass, indexed by material, attached to one liquid phase. */
export class SedimentSimulation {
  readonly maxCellsPerStep: number;
  readonly maxDebtEntries: number;
  private readonly store: SedimentStore;
  private readonly detach: () => void;
  private disposed = false;
  private readonly sources = new Map<number, number>();
  private readonly sinks = new Map<number, number>();
  private erosionDebt = new Map<string, number>();
  private settlingDebt = new Map<string, number>();
  private granularDebt = new Map<string, number>();
  constructor(
    readonly liquid: LiquidSimulation,
    options: SedimentOptions = {}
  ) {
    const maxMaterials = options.maxMaterialsPerChunk ?? 8,
      maxMass = options.maxMassPerCell ?? 1_000_000;
    this.maxCellsPerStep = options.maxCellsPerStep ?? 131072;
    this.maxDebtEntries = options.maxDebtEntries ?? 1_048_576;
    integer(maxMaterials, 'maxMaterialsPerChunk', 1, 65535);
    finite(maxMass, 'maxMassPerCell', Number.MIN_VALUE);
    integer(this.maxCellsPerStep, 'maxCellsPerStep', 1, 16_777_216);
    integer(this.maxDebtEntries, 'maxDebtEntries', 1, Number.MAX_SAFE_INTEGER);
    this.store = new SedimentStore(liquid.world, maxMaterials, maxMass);
    this.detach = liquid.attachSedimentTransport({
      prepare: (regions, initial, transfers) =>
        prepareSedimentTransport(this.store, regions, initial, transfers)
    });
  }
  private check(): void {
    if (this.disposed) throw new Error('SedimentSimulation is disposed');
  }
  private locate(position: VoxelCoord): { coord: VoxelCoord; index: number } {
    if (position.length !== 3) throw new RangeError('Expected three coordinates');
    position.forEach((n) =>
      integer(n, 'coordinate', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
    );
    const s = this.liquid.world.chunkSize,
      coord = position.map((n) => Math.floor(n / s)) as unknown as VoxelCoord;
    const local = position.map((n, i) => n - coord[i]! * s);
    return { coord, index: local[0]! + s * (local[1]! + s * local[2]!) };
  }
  getMass(position: VoxelCoord, materialId: number): number {
    this.check();
    this.liquid.world.materials.get(materialId);
    const { coord, index } = this.locate(position);
    return this.store.find(coord)?.get(materialId)?.[index] ?? 0;
  }
  /** External sediment source; the target must contain free liquid. */
  add(position: VoxelCoord, materialId: number, mass: number): void {
    this.check();
    finite(mass, 'mass', Number.MIN_VALUE);
    const world = this.liquid.world,
      material = world.materials.get(materialId);
    if (material.density <= 0) throw new Error('Sediment density must be positive');
    if (this.liquid.getPrimaryAmount(position) <= 0)
      throw new Error('Sediment source requires free liquid');
    if (world.revision >= Number.MAX_SAFE_INTEGER) throw new Error('World revisions exhausted');
    const total = (this.sources.get(materialId) ?? 0) + mass;
    if (!Number.isFinite(total)) throw new RangeError('Sediment source total overflow');
    const { coord, index } = this.locate(position),
      txn = this.store.begin();
    try {
      txn.add(coord, index, materialId, mass);
      world.markStateChanged();
      txn.commit();
      this.sources.set(materialId, total);
    } catch (error) {
      txn.rollback();
      throw error;
    }
  }
  /** External sediment sink, including material retained after the liquid drains. */
  remove(position: VoxelCoord, materialId: number, mass: number): void {
    this.check();
    finite(mass, 'mass', Number.MIN_VALUE);
    this.liquid.world.materials.get(materialId);
    const total = (this.sinks.get(materialId) ?? 0) + mass;
    if (!Number.isFinite(total)) throw new RangeError('Sediment sink total overflow');
    const { coord, index } = this.locate(position),
      txn = this.store.begin();
    try {
      txn.remove(coord, index, materialId, mass);
      this.liquid.world.markStateChanged();
      txn.commit();
      this.sinks.set(materialId, total);
    } catch (error) {
      txn.rollback();
      throw error;
    }
  }
  totals(): ReadonlyMap<number, number> {
    this.check();
    return this.store.totals();
  }
  stats(): {
    residentBytes: number;
    debtEntries: number;
    sources: ReadonlyMap<number, number>;
    sinks: ReadonlyMap<number, number>;
  } {
    this.check();
    return {
      residentBytes: this.store.residentBytes,
      debtEntries: this.erosionDebt.size + this.settlingDebt.size + this.granularDebt.size,
      sources: new Map(this.sources),
      sinks: new Map(this.sinks)
    };
  }
  /** Run erosion, settling and granular relaxation for one leased group. */
  step(scheduler: PlanetScheduler, lease: RegionStepLease): boolean {
    this.check();
    if (scheduler.world !== this.liquid.world)
      throw new Error('Scheduler belongs to a different world');
    return runSedimentStep(
      this.liquid,
      this.store,
      scheduler,
      lease,
      this.maxCellsPerStep,
      this.maxDebtEntries,
      { erosion: this.erosionDebt, settling: this.settlingDebt, granular: this.granularDebt },
      (next) => {
        this.erosionDebt = next.erosion;
        this.settlingDebt = next.settling;
        this.granularDebt = next.granular;
      }
    );
  }
  dispose(options: { discard?: boolean } = {}): void {
    if (this.disposed) return;
    if (!options.discard && [...this.store.totals().values()].some((v) => v !== 0))
      throw new Error('Sediment remains; remove it or explicitly discard it');
    this.store.dispose();
    this.detach();
    this.disposed = true;
  }
}

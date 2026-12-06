import { LiquidSimulation } from './liquid';
import { prepareSoluteTransport } from './solute-transport';
import { SedimentStore } from './sediment-store';
import { runSoluteStep } from './solute-step';
import { PlanetScheduler, type RegionStepLease } from './scheduler';
import type { VoxelCoord } from './types';
import { finite, integer } from './validation';
import { poreProperties } from './liquid-pore';

export interface SoluteRule {
  readonly materialId: number;
  /** Maximum dissolved mass per unit of free liquid. */
  readonly solubility: number;
  /** Rates are solid occupancy units per simulated second. */
  readonly dissolveRate: number;
  readonly precipitateRate: number;
  /** A pore below this effective permeability retains the solute at the source. */
  readonly minPorePermeability?: number;
}
export interface SoluteOptions {
  readonly rules: readonly SoluteRule[];
  /** Carrier for these solutes; secondary requires an attached ImmiscibleSimulation. */
  readonly phase?: 'primary' | 'secondary';
  readonly maxMaterialsPerChunk?: number;
  readonly maxMassPerCell?: number;
  readonly maxCellsPerStep?: number;
  readonly maxDebtEntries?: number;
}

/** Dissolved material carried by the existing single liquid phase in free space and pores. */
export class SoluteSimulation {
  readonly maxCellsPerStep: number;
  readonly maxDebtEntries: number;
  readonly phase: 'primary' | 'secondary';
  private readonly rules = new Map<number, SoluteRule>();
  private readonly free: SedimentStore;
  private readonly pore: SedimentStore;
  private readonly detach: () => void;
  private readonly sources = new Map<number, number>();
  private readonly sinks = new Map<number, number>();
  private debts = new Map<string, number>();
  private disposed = false;
  constructor(
    readonly liquid: LiquidSimulation,
    options: SoluteOptions
  ) {
    const maxMaterials = options.maxMaterialsPerChunk ?? 8,
      maxMass = options.maxMassPerCell ?? 1_000_000;
    this.phase = options.phase ?? 'primary';
    if (this.phase !== 'primary' && this.phase !== 'secondary')
      throw new Error('Invalid solvent phase');
    this.maxCellsPerStep = options.maxCellsPerStep ?? 131072;
    this.maxDebtEntries = options.maxDebtEntries ?? 1_048_576;
    integer(maxMaterials, 'maxMaterialsPerChunk', 1, 65535);
    finite(maxMass, 'maxMassPerCell', Number.MIN_VALUE);
    integer(this.maxCellsPerStep, 'maxCellsPerStep', 1, 16_777_216);
    integer(this.maxDebtEntries, 'maxDebtEntries', 1, Number.MAX_SAFE_INTEGER);
    for (const rule of options.rules) {
      const material = liquid.world.materials.get(rule.materialId);
      if (material.density <= 0 || this.rules.has(rule.materialId))
        throw new Error('Invalid or duplicate solute material');
      finite(rule.solubility, 'solubility', 0);
      finite(rule.dissolveRate, 'dissolveRate', 0);
      finite(rule.precipitateRate, 'precipitateRate', 0);
      finite(rule.minPorePermeability ?? 0, 'minPorePermeability', 0);
      this.rules.set(rule.materialId, Object.freeze({ ...rule }));
    }
    this.free = new SedimentStore(liquid.world, maxMaterials, maxMass);
    this.pore = new SedimentStore(liquid.world, maxMaterials, maxMass);
    const hasPoreFilters = [...this.rules.values()].some(
      (rule) => (rule.minPorePermeability ?? 0) > 0
    );
    this.detach = liquid.attachSoluteTransport({
      phase: this.phase,
      needsPoreTransfers: true,
      prepare: (regions, initial, transfers, porous) =>
        prepareSoluteTransport(
          this.free,
          this.pore,
          regions,
          initial,
          transfers,
          porous,
          hasPoreFilters
            ? (material, coord, index) => {
                const minimum = this.rules.get(material)?.minPorePermeability ?? 0;
                if (!minimum) return true;
                const size = liquid.world.chunkSize;
                const position: VoxelCoord = [
                  coord[0] * size + (index % size),
                  coord[1] * size + (Math.floor(index / size) % size),
                  coord[2] * size + Math.floor(index / (size * size))
                ];
                return liquid.getPoreCell(position).permeability >= minimum;
              }
            : undefined
        ),
      validateSolid: (position, cell) => {
        const { coord, index } = this.locate(position),
          fields = this.pore.find(coord);
        if (!fields || ![...fields.values()].some((values) => values[index]! > 0)) return;
        if (
          poreProperties(liquid.world, cell).capacity <
          poreProperties(liquid.world, liquid.world.sampleCell(position)).capacity
        )
          throw new Error('Solid edit would strand pore solute');
      }
    });
  }
  private check(): void {
    if (this.disposed) throw new Error('SoluteSimulation is disposed');
  }
  private locate(position: VoxelCoord): { coord: VoxelCoord; index: number } {
    if (position.length !== 3) throw new RangeError('Expected three coordinates');
    position.forEach((n) =>
      integer(n, 'coordinate', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
    );
    const s = this.liquid.world.chunkSize,
      coord = position.map((n) => Math.floor(n / s)) as unknown as VoxelCoord;
    const p = position.map((n, i) => n - coord[i]! * s);
    return { coord, index: p[0]! + s * (p[1]! + s * p[2]!) };
  }
  getMass(position: VoxelCoord, materialId: number, compartment: 'free' | 'pore' = 'free'): number {
    this.check();
    if (!this.rules.has(materialId)) throw new Error('Unknown solute');
    if (compartment !== 'free' && compartment !== 'pore') throw new Error('Invalid compartment');
    const { coord, index } = this.locate(position);
    return (
      (compartment === 'free' ? this.free : this.pore).find(coord)?.get(materialId)?.[index] ?? 0
    );
  }
  /** Whether this solvent has a rule for the material. */
  hasMaterial(materialId: number): boolean {
    this.check();
    return this.rules.has(materialId);
  }
  /** Explicit source into wet free liquid. */
  add(position: VoxelCoord, materialId: number, mass: number): void {
    this.check();
    finite(mass, 'mass', Number.MIN_VALUE);
    const rule = this.rules.get(materialId);
    if (!rule) throw new Error('Unknown solute');
    const water =
      this.phase === 'primary'
        ? this.liquid.getPrimaryAmount(position)
        : this.liquid.getSecondaryAmount(position);
    if (water <= 0 || this.getMass(position, materialId) + mass > rule.solubility * water)
      throw new RangeError('Solubility or liquid capacity exceeded');
    const total = (this.sources.get(materialId) ?? 0) + mass;
    if (!Number.isFinite(total)) throw new RangeError('Solute source total overflow');
    const { coord, index } = this.locate(position),
      txn = this.free.begin();
    try {
      txn.add(coord, index, materialId, mass);
      this.liquid.world.markStateChanged();
      txn.commit();
      this.sources.set(materialId, total);
    } catch (error) {
      txn.rollback();
      throw error;
    }
  }
  /** Explicit sink from either free liquid or pores, including dry residue. */
  remove(
    position: VoxelCoord,
    materialId: number,
    mass: number,
    compartment: 'free' | 'pore' = 'free'
  ): void {
    this.check();
    finite(mass, 'mass', Number.MIN_VALUE);
    if (!this.rules.has(materialId)) throw new Error('Unknown solute');
    if (compartment !== 'free' && compartment !== 'pore') throw new Error('Invalid compartment');
    const total = (this.sinks.get(materialId) ?? 0) + mass;
    if (!Number.isFinite(total)) throw new RangeError('Solute sink total overflow');
    const { coord, index } = this.locate(position),
      txn = (compartment === 'free' ? this.free : this.pore).begin();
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
    const total = this.free.totals();
    for (const [id, mass] of this.pore.totals()) total.set(id, (total.get(id) ?? 0) + mass);
    return total;
  }
  stats(): {
    residentBytes: number;
    debtEntries: number;
    sources: ReadonlyMap<number, number>;
    sinks: ReadonlyMap<number, number>;
  } {
    this.check();
    return {
      residentBytes: this.free.residentBytes + this.pore.residentBytes,
      debtEntries: this.debts.size,
      sources: new Map(this.sources),
      sinks: new Map(this.sinks)
    };
  }
  step(scheduler: PlanetScheduler, lease: RegionStepLease): boolean {
    this.check();
    if (scheduler.world !== this.liquid.world)
      throw new Error('Scheduler belongs to a different world');
    return runSoluteStep(
      this.liquid,
      this.free,
      this.rules,
      this.phase,
      scheduler,
      lease,
      this.maxCellsPerStep,
      this.maxDebtEntries,
      this.debts,
      (next) => {
        this.debts = next;
      }
    );
  }
  dispose(options: { discard?: boolean } = {}): void {
    if (this.disposed) return;
    if (!options.discard && [...this.totals().values()].some((v) => v !== 0))
      throw new Error('Solute remains; remove it or explicitly discard it');
    this.free.dispose();
    this.pore.dispose();
    this.detach();
    this.disposed = true;
  }
}

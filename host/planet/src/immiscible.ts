import { faceGravity } from './liquid-gravity';
import { LiquidSimulation } from './liquid';
import type {
  LiquidPhaseTransport,
  LiquidTransfer,
  PoreTransfer,
  PreparedTransport
} from './liquid-transport';
import { DISPERSED, prepareImmiscibleTransport, SECONDARY } from './immiscible-transport';
import { SedimentStore } from './sediment-store';
import { PlanetScheduler, type RegionStepLease } from './scheduler';
import type { VoxelCoord } from './types';
import { finite, integer } from './validation';
import type { LiquidSurfaceSource } from './liquid-mesh';
import { neighborCellIndices, occupiedFaceMask, positiveRegionNeighbors } from './region-neighbors';

export interface ImmiscibleOptions {
  readonly primaryDensity: number;
  readonly secondaryDensity: number;
  readonly secondaryViscosity: number;
  /** Relaxation per second; gameplay approximation, not a physical diffusion coefficient. */
  readonly separationRate: number;
  /** Effective pore permeability required by the secondary phase. */
  readonly minPorePermeability?: number;
  readonly maxCellsPerStep?: number;
}
export interface PhaseCell {
  readonly primary: number;
  readonly secondary: number;
  readonly dispersed: number;
  readonly primaryFlow: VoxelCoord;
  readonly secondaryFlow: VoxelCoord;
}
const key = (p: VoxelCoord) => p.join(',');

/** Two conservative immiscible phase inventories within the existing bulk liquid. */
export class ImmiscibleSimulation {
  private readonly free: SedimentStore;
  private readonly pore: SedimentStore;
  private readonly detach: () => void;
  private readonly transport: LiquidPhaseTransport;
  private readonly flows = new Map<string, Float32Array>();
  private disposed = false;
  readonly primaryDensity: number;
  readonly secondaryDensity: number;
  readonly secondaryViscosity: number;
  readonly separationRate: number;
  readonly maxCellsPerStep: number;
  readonly minPorePermeability: number;
  readonly primarySurface: LiquidSurfaceSource;
  readonly secondarySurface: LiquidSurfaceSource;
  constructor(
    readonly liquid: LiquidSimulation,
    options: ImmiscibleOptions
  ) {
    this.primaryDensity = options.primaryDensity;
    this.secondaryDensity = options.secondaryDensity;
    this.secondaryViscosity = options.secondaryViscosity;
    this.separationRate = options.separationRate;
    this.minPorePermeability = options.minPorePermeability ?? 0;
    this.maxCellsPerStep = options.maxCellsPerStep ?? liquid.maxCellsPerStep;
    finite(this.primaryDensity, 'primaryDensity', Number.MIN_VALUE);
    finite(this.secondaryDensity, 'secondaryDensity', Number.MIN_VALUE);
    finite(this.secondaryViscosity, 'secondaryViscosity', Number.MIN_VALUE);
    finite(this.separationRate, 'separationRate', 0);
    finite(this.minPorePermeability, 'minPorePermeability', 0);
    integer(this.maxCellsPerStep, 'maxCellsPerStep', 1, 16_777_216);
    this.free = new SedimentStore(liquid.world, 2, 1);
    this.pore = new SedimentStore(liquid.world, 2, 1);
    this.primarySurface = {
      world: liquid.world,
      maxFlow: liquid.maxFlow,
      gravity: liquid.gravity,
      getCell: (position) => {
        const cell = this.getCell(position);
        return { amount: cell.primary, flow: cell.primaryFlow };
      }
    };
    this.secondarySurface = {
      world: liquid.world,
      maxFlow: liquid.maxFlow,
      gravity: liquid.gravity,
      getCell: (position) => {
        const cell = this.getCell(position);
        return { amount: cell.secondary, flow: cell.secondaryFlow };
      }
    };
    this.transport = {
      secondaryViscosity: this.secondaryViscosity,
      minPorePermeability: this.minPorePermeability,
      secondaryAmount: (position, pore) => this.amount(position, pore, SECONDARY),
      copySecondary: (coord, pore) =>
        (pore ? this.pore : this.free).find(coord)?.get(SECONDARY)?.slice(),
      primaryFlow: (position) => this.getCell(position).primaryFlow,
      prepare: (regions, initial, transfers, final, porous, finalPore) => {
        const staged = prepareImmiscibleTransport(
          this.free,
          this.pore,
          regions,
          initial,
          transfers,
          final,
          porous,
          finalPore,
          liquid.viscosity,
          this.secondaryViscosity
        );
        try {
          const size = liquid.world.chunkSize,
            count = size ** 3;
          const vectors = regions.map(() => new Float32Array(count * 6));
          const position = (index: number) => {
            const region = regions[Math.floor(index / count)]!,
              i = index % count;
            return [
              region[0] * size + (i % size),
              region[1] * size + (Math.floor(i / size) % size),
              region[2] * size + Math.floor(i / (size * size))
            ];
          };
          const accumulate = (moves: readonly LiquidTransfer[], offset: number) => {
            for (const move of moves) {
              const a = position(move.source),
                b = position(move.destination);
              for (let axis = 0; axis < 3; axis++) {
                const speed =
                  move.volume >= liquid.maxFlow * liquid.stepSeconds
                    ? liquid.maxFlow
                    : move.volume / liquid.stepSeconds;
                const delta = (b[axis]! - a[axis]!) * speed;
                for (const i of [move.source, move.destination]) {
                  const vector = vectors[Math.floor(i / count)]!,
                    at = (i % count) * 6 + offset + axis;
                  vector[at] = Math.max(
                    -liquid.maxFlow,
                    Math.min(liquid.maxFlow, vector[at]! + delta)
                  );
                }
              }
            }
          };
          accumulate(staged.primaryTransfers, 0);
          accumulate(staged.secondaryTransfers, 3);
          for (const vector of vectors)
            for (let i = 0; i < vector.length; i += 3) {
              const magnitude = Math.hypot(vector[i]!, vector[i + 1]!, vector[i + 2]!);
              if (magnitude > liquid.maxFlow)
                for (let axis = 0; axis < 3; axis++)
                  vector[i + axis]! *= liquid.maxFlow / magnitude;
            }
          return {
            ...staged,
            get primaryPorous() {
              return staged.primaryPorous;
            },
            get secondaryPorous() {
              return staged.secondaryPorous;
            },
            commit: () => {
              staged.commit();
              regions.forEach((coord, i) => this.flows.set(key(coord), vectors[i]!));
            }
          };
        } catch (error) {
          staged.rollback();
          throw error;
        }
      }
    };
    this.detach = liquid.attachPhaseTransport(this.transport);
  }
  private check(): void {
    if (this.disposed) throw new Error('ImmiscibleSimulation is disposed');
  }
  private locate(position: VoxelCoord): { coord: VoxelCoord; index: number } {
    if (position.length !== 3) throw new RangeError('Expected three coordinates');
    position.forEach((n) =>
      integer(n, 'coordinate', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
    );
    const size = this.liquid.world.chunkSize;
    const coord = position.map((n) => Math.floor(n / size)) as unknown as VoxelCoord;
    const p = position.map((n, i) => n - coord[i]! * size);
    return { coord, index: p[0]! + size * (p[1]! + size * p[2]!) };
  }
  private amount(position: VoxelCoord, pore: boolean, field: number): number {
    this.check();
    const { coord, index } = this.locate(position);
    return (pore ? this.pore : this.free).find(coord)?.get(field)?.[index] ?? 0;
  }
  getCell(position: VoxelCoord, compartment: 'free' | 'pore' = 'free'): PhaseCell {
    this.check();
    if (compartment !== 'free' && compartment !== 'pore') throw new Error('Invalid compartment');
    const isPore = compartment === 'pore',
      bulk = isPore
        ? this.liquid.getPoreCell(position).amount
        : this.liquid.getCell(position).amount;
    const { coord, index } = this.locate(position),
      flow = this.flows.get(key(coord));
    const vector = (offset: number): VoxelCoord =>
      flow
        ? [flow[index * 6 + offset]!, flow[index * 6 + offset + 1]!, flow[index * 6 + offset + 2]!]
        : [0, 0, 0];
    const secondary = this.amount(position, isPore, SECONDARY);
    return {
      primary: bulk - secondary,
      secondary,
      dispersed: this.amount(position, isPore, DISPERSED),
      primaryFlow: isPore ? [0, 0, 0] : vector(0),
      secondaryFlow: isPore ? [0, 0, 0] : vector(3)
    };
  }
  /** Inject secondary phase without converting or disturbing existing primary liquid. */
  add(position: VoxelCoord, amount: number, compartment: 'free' | 'pore' = 'free'): void {
    this.check();
    finite(amount, 'amount', Number.MIN_VALUE);
    if (compartment !== 'free' && compartment !== 'pore') throw new Error('Invalid compartment');
    const pore = compartment === 'pore',
      { coord, index } = this.locate(position),
      txn = (pore ? this.pore : this.free).begin();
    try {
      txn.add(coord, index, SECONDARY, amount);
      if (pore) this.liquid.addPoreLiquid(position, amount);
      else this.liquid.addLiquid(position, amount);
      txn.commit();
    } catch (error) {
      txn.rollback();
      throw error;
    }
  }
  /** Remove secondary liquid and its dispersed fraction proportionally. */
  remove(position: VoxelCoord, amount: number, compartment: 'free' | 'pore' = 'free'): void {
    this.check();
    finite(amount, 'amount', Number.MIN_VALUE);
    if (compartment !== 'free' && compartment !== 'pore') throw new Error('Invalid compartment');
    const pore = compartment === 'pore',
      { coord, index } = this.locate(position),
      txn = (pore ? this.pore : this.free).begin();
    try {
      const secondary = txn.get(coord, index, SECONDARY),
        dispersed = txn.get(coord, index, DISPERSED);
      if (amount > secondary) throw new RangeError('Insufficient secondary liquid');
      txn.remove(coord, index, SECONDARY, amount);
      const removedDispersion = amount === secondary ? dispersed : (dispersed * amount) / secondary;
      if (removedDispersion) txn.remove(coord, index, DISPERSED, removedDispersion);
      this.liquid.removeSecondaryLiquid(this.transport, position, amount, pore);
      txn.commit();
    } catch (error) {
      txn.rollback();
      throw error;
    }
  }
  /** Disperse a fraction of the remaining secondary phase in a cell containing both liquids. */
  agitate(position: VoxelCoord, intensity: number, compartment: 'free' | 'pore' = 'free'): void {
    this.check();
    finite(intensity, 'intensity', 0, 1);
    if (compartment !== 'free' && compartment !== 'pore') throw new Error('Invalid compartment');
    const current = this.getCell(position, compartment);
    if (!current.primary || !current.secondary || !intensity) return;
    const { coord, index } = this.locate(position),
      txn = (compartment === 'pore' ? this.pore : this.free).begin();
    try {
      txn.add(coord, index, DISPERSED, (current.secondary - current.dispersed) * intensity);
      this.liquid.world.markStateChanged();
      txn.commit();
    } catch (error) {
      txn.rollback();
      throw error;
    }
  }
  totals(): { free: number; pore: number; dispersed: number } {
    this.check();
    const free = this.free.totals(),
      pore = this.pore.totals();
    return {
      free: free.get(SECONDARY) ?? 0,
      pore: pore.get(SECONDARY) ?? 0,
      dispersed: (free.get(DISPERSED) ?? 0) + (pore.get(DISPERSED) ?? 0)
    };
  }
  /** Owned phase buffers only; excludes temporary arrays and JavaScript objects. */
  stats(): { residentBytes: number; flowRegions: number } {
    this.check();
    let residentBytes = this.free.residentBytes + this.pore.residentBytes;
    for (const flow of this.flows.values()) residentBytes += flow.byteLength;
    return { residentBytes, flowRegions: this.flows.size };
  }
  /** Release derived flow for an empty chunk without discarding either phase. */
  releaseEmptyFlowChunk(coord: VoxelCoord): boolean {
    this.check();
    if (coord.length !== 3) throw new RangeError('Expected three coordinates');
    for (const value of coord)
      integer(value, 'chunk coordinate', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    if (this.free.find(coord)?.size || this.pore.find(coord)?.size) return false;
    const bulk = this.liquid.snapshotAmounts(coord);
    if (bulk.free?.some((value) => value !== 0) || bulk.pore?.some((value) => value !== 0))
      return false;
    return this.flows.delete(key(coord));
  }
  /** Exchange equal volumes across leased cell faces, preserving total liquid and carried primary components. */
  step(scheduler: PlanetScheduler, lease: RegionStepLease): boolean {
    this.check();
    if (scheduler.world !== this.liquid.world)
      throw new Error('Scheduler belongs to a different world');
    if (!scheduler.isCurrent(lease)) {
      scheduler.complete(lease);
      return false;
    }
    const world = this.liquid.world,
      size = world.chunkSize,
      count = size ** 3,
      total = count * lease.regions.length;
    const free = this.free.begin(),
      pore = this.pore.begin();
    let carried: PreparedTransport | undefined,
      committed = false;
    try {
      if (!Number.isSafeInteger(total) || total > this.maxCellsPerStep)
        throw new RangeError('Phase step cell limit exceeded');
      if (world.revision >= Number.MAX_SAFE_INTEGER) throw new Error('World revisions exhausted');
      const primary = new Float64Array(total),
        primaryPore = new Float64Array(total);
      const oil = new Float64Array(total),
        oilPore = new Float64Array(total);
      const movable = new Float64Array(total),
        movablePore = new Float64Array(total);
      const primaryRemaining = new Float64Array(total),
        primaryPoreRemaining = new Float64Array(total);
      const flows = lease.regions.map(() => new Float32Array(count * 6));
      const transfers: LiquidTransfer[] = [],
        poreTransfers: PoreTransfer[] = [];
      const regionNeighbors = positiveRegionNeighbors(lease.regions),
        strides = [1, size, size * size];
      const occupied: number[] = [];
      const activeByRegion = lease.regions.map((coord, r) => {
        const indices = this.liquid.activeIndices(coord);
        for (const index of indices) occupied.push(r * count + index);
        return indices;
      });
      const candidates =
        occupied.length * 16 >= total
          ? Array.from({ length: total }, (_, i) => i)
          : neighborCellIndices(size, lease.regions, regionNeighbors, occupied);
      const position = (r: number, i: number): VoxelCoord => {
        const coord = lease.regions[r]!;
        return [
          coord[0] * size + (i % size),
          coord[1] * size + (Math.floor(i / size) % size),
          coord[2] * size + Math.floor(i / (size * size))
        ];
      };
      const reference = (i: number) => ({
        coord: lease.regions[Math.floor(i / count)]!,
        index: i % count
      });
      for (let r = 0; r < lease.regions.length; r++) {
        const coord = lease.regions[r]!,
          bulk = this.liquid.snapshotAmounts(coord);
        const freeFields = this.free.find(coord),
          poreFields = this.pore.find(coord);
        const freeOil = freeFields?.get(SECONDARY),
          poreOil = poreFields?.get(SECONDARY);
        const freeDispersion = freeFields?.get(DISPERSED),
          poreDispersion = poreFields?.get(DISPERSED);
        for (const local of activeByRegion[r]!) {
          const i = r * count + local;
          oil[i] = freeOil?.[local] ?? 0;
          oilPore[i] = poreOil?.[local] ?? 0;
          primary[i] = (bulk.free?.[local] ?? 0) - oil[i]!;
          primaryPore[i] = (bulk.pore?.[local] ?? 0) - oilPore[i]!;
          if (primary[i]! < -1e-12 || primaryPore[i]! < -1e-12)
            throw new Error('Invalid phase inventory');
          const d = freeDispersion?.[local] ?? 0,
            dp = poreDispersion?.[local] ?? 0;
          movable[i] = Math.max(0, oil[i]! - d);
          movablePore[i] = Math.max(0, oilPore[i]! - dp);
          primaryRemaining[i] = Math.max(0, primary[i]!);
          primaryPoreRemaining[i] = Math.max(0, primaryPore[i]!);
          const decay = Math.min(1, this.separationRate * this.liquid.stepSeconds);
          if (d && decay) free.remove(coord, local, DISPERSED, d * decay);
          if (dp && decay) pore.remove(coord, local, DISPERSED, dp * decay);
        }
      }
      let porePermeability: Float64Array | undefined;
      if (occupied.some((i) => oilPore[i] !== 0)) {
        porePermeability = new Float64Array(total);
        const permeabilityByMaterial = new Map<number, number>();
        let previousRegion = -1;
        let snapshot: ReturnType<typeof world.getChunk> | undefined;
        for (const global of candidates) {
          const r = Math.floor(global / count),
            i = global % count;
          if (r !== previousRegion) {
            snapshot = world.getChunk(lease.regions[r]!);
            previousRegion = r;
          }
          if (!snapshot!.occupancy[i]) continue;
          const id = snapshot!.materials[i]!,
            compaction = snapshot!.compaction[i]!;
          const cacheKey = id * 256 + compaction;
          let permeability = permeabilityByMaterial.get(cacheKey);
          if (permeability === undefined) {
            permeability = world.materials.effective(id, compaction).permeability;
            permeabilityByMaterial.set(cacheKey, permeability);
          }
          porePermeability[r * count + i] = permeability;
        }
      }
      const densitySign = Math.sign(this.secondaryDensity - this.primaryDensity);
      const densityContrast =
        Math.abs(this.secondaryDensity - this.primaryDensity) /
        Math.max(this.primaryDensity, this.secondaryDensity);
      const faces = occupiedFaceMask(
        size,
        lease.regions,
        regionNeighbors,
        movable,
        movablePore,
        occupied
      );
      const exchange = (a: number, b: number, axis: number, gravity: number, isPore: boolean) => {
        if (!gravity || !densitySign || !densityContrast) return;
        const secondaryDirection = Math.sign(gravity) * densitySign;
        const src = secondaryDirection > 0 ? a : b,
          dst = secondaryDirection > 0 ? b : a;
        if (
          isPore &&
          this.minPorePermeability > 0 &&
          (porePermeability?.[dst] ?? 0) < this.minPorePermeability
        )
          return;
        const availableOil = isPore ? movablePore : movable,
          availablePrimary = isPore ? primaryPoreRemaining : primaryRemaining;
        const factor = Math.min(
          1 / 6,
          (this.liquid.stepSeconds * this.separationRate * densityContrast * Math.abs(gravity)) /
            (6 * this.secondaryViscosity)
        );
        const volume = Math.min(availableOil[src]!, availablePrimary[dst]!) * factor;
        if (!(volume > this.liquid.minTransfer)) return;
        const from = reference(src),
          to = reference(dst),
          txn = isPore ? pore : free;
        const fromOil = txn.get(from.coord, from.index, SECONDARY),
          toOil = txn.get(to.coord, to.index, SECONDARY);
        if (fromOil - volume === fromOil || toOil + volume === toOil) return;
        txn.remove(from.coord, from.index, SECONDARY, volume);
        txn.add(to.coord, to.index, SECONDARY, volume);
        availableOil[src]! -= volume;
        availablePrimary[dst]! -= volume;
        if (isPore)
          poreTransfers.push({
            source: dst,
            destination: src,
            volume,
            sourcePore: true,
            destinationPore: true
          });
        else {
          transfers.push({ source: dst, destination: src, volume });
          const speed =
            volume >= this.liquid.maxFlow * this.liquid.stepSeconds
              ? this.liquid.maxFlow
              : volume / this.liquid.stepSeconds;
          for (const i of [src, dst]) {
            const f = flows[Math.floor(i / count)]!,
              base = (i % count) * 6;
            f[base + axis] = Math.max(
              -this.liquid.maxFlow,
              Math.min(this.liquid.maxFlow, f[base + axis]! - secondaryDirection * speed)
            );
            f[base + 3 + axis] = Math.max(
              -this.liquid.maxFlow,
              Math.min(this.liquid.maxFlow, f[base + 3 + axis]! + secondaryDirection * speed)
            );
          }
        }
      };
      for (const a of candidates) {
        const r = Math.floor(a / count),
          i = a % count;
        const x = i % size,
          y = Math.floor(i / size) % size,
          z = Math.floor(i / (size * size));
        if (!faces[a]) continue;
        for (let axis = 0; axis < 3; axis++) {
          if (!(faces[a]! & (1 << axis))) continue;
          const local = axis === 0 ? x : axis === 1 ? y : z;
          const stride = strides[axis]!;
          let b = a + stride;
          if (local === size - 1) {
            const nr = regionNeighbors[r * 3 + axis]!;
            if (nr < 0) continue;
            b = nr * count + i - (size - 1) * stride;
          }
          if (!movable[a] && !movable[b] && !movablePore[a] && !movablePore[b]) continue;
          const p = position(r, i);
          const gravity =
            faceGravity(this.liquid.gravity, p[0], p[1], p[2], axis, world.cellSize) *
            this.liquid.gravityScale;
          exchange(a, b, axis, gravity, false);
          // Pore displacement is only possible through mutually permeable solids.
          if (oilPore[a] || oilPore[b]) {
            const permeability = Math.min(porePermeability![a]!, porePermeability![b]!);
            exchange(a, b, axis, gravity * permeability, true);
          }
        }
      }
      const secondaryTransfers = transfers.map((t) => ({
        source: t.destination,
        destination: t.source,
        volume: t.volume
      }));
      const secondaryPoreTransfers = poreTransfers.map((t) => ({
        source: t.destination,
        destination: t.source,
        volume: t.volume,
        sourcePore: true,
        destinationPore: true
      }));
      for (const vector of flows)
        for (let i = 0; i < vector.length; i += 3) {
          const magnitude = Math.hypot(vector[i]!, vector[i + 1]!, vector[i + 2]!);
          if (magnitude > this.liquid.maxFlow)
            for (let axis = 0; axis < 3; axis++)
              vector[i + axis]! *= this.liquid.maxFlow / magnitude;
        }
      carried = this.liquid.preparePrimaryTransport(
        lease.regions,
        primary,
        transfers,
        { initialFree: primary, initialPore: primaryPore, transfers: poreTransfers },
        oil,
        secondaryTransfers,
        { initialFree: oil, initialPore: oilPore, transfers: secondaryPoreTransfers }
      );
      if (!scheduler.complete(lease)) {
        carried.rollback();
        free.rollback();
        pore.rollback();
        return false;
      }
      committed = true;
      world.markStateChanged();
      free.commit();
      pore.commit();
      carried.commit();
      lease.regions.forEach((coord, i) => this.flows.set(key(coord), flows[i]!));
      return true;
    } catch (error) {
      if (!committed) {
        carried?.rollback();
        free.rollback();
        pore.rollback();
        scheduler.retry(lease);
      }
      throw error;
    }
  }
  dispose(options: { discard?: boolean } = {}): void {
    if (this.disposed) return;
    const total = this.totals();
    if (!options.discard && (total.free || total.pore))
      throw new Error('Secondary liquid remains; drain it or explicitly discard it');
    if (options.discard && (total.free || total.pore))
      throw new Error('Remove secondary liquid before disposal');
    this.detach();
    this.free.dispose();
    this.pore.dispose();
    this.flows.clear();
    this.disposed = true;
  }
}

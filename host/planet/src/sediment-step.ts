import type { LiquidSimulation } from './liquid';
import { poreProperties } from './liquid-pore';
import { neighborCellIndices, positiveRegionNeighbors } from './region-neighbors';
import type { PlanetScheduler, RegionStepLease } from './scheduler';
import { occupiedComponentIndices, SedimentStore } from './sediment-store';
import type { VoxelCell, VoxelCoord } from './types';

export interface SedimentDebts {
  erosion: Map<string, number>;
  settling: Map<string, number>;
  granular: Map<string, number>;
}
const key = (p: VoxelCoord) => p.join(',');
const neighbors: VoxelCoord[] = [
  [0, 0, 0],
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1]
];
const add = (a: VoxelCoord, b: VoxelCoord): VoxelCoord => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];

function downward(liquid: LiquidSimulation, p: VoxelCoord): VoxelCoord | undefined {
  const g = liquid.gravity;
  const v =
    g.type === 'constant'
      ? g.vector
      : [
          g.center[0] - (p[0] + 0.5) * liquid.world.cellSize,
          g.center[1] - (p[1] + 0.5) * liquid.world.cellSize,
          g.center[2] - (p[2] + 0.5) * liquid.world.cellSize
        ];
  if (g.type === 'radial' && g.strength === 0) return undefined;
  const axis =
    Math.abs(v[0]!) >= Math.abs(v[1]!) && Math.abs(v[0]!) >= Math.abs(v[2]!)
      ? 0
      : Math.abs(v[1]!) >= Math.abs(v[2]!)
        ? 1
        : 2;
  if (!Number.isFinite(v[axis]!)) throw new RangeError('Invalid local gravity');
  if (!v[axis]) return undefined;
  const result: [number, number, number] = [0, 0, 0];
  result[axis] = Math.sign(v[axis]!);
  return result;
}

/** Conservative integer-occupancy erosion, deposition and simple gravity relaxation. */
export function runSedimentStep(
  liquid: LiquidSimulation,
  store: SedimentStore,
  scheduler: PlanetScheduler,
  lease: RegionStepLease,
  maxCells: number,
  maxDebtEntries: number,
  debts: SedimentDebts,
  commitDebts: (value: SedimentDebts) => void
): boolean {
  if (!scheduler.isCurrent(lease)) {
    scheduler.complete(lease);
    return false;
  }
  const world = liquid.world,
    size = world.chunkSize,
    count = size ** 3,
    total = count * lease.regions.length;
  const txn = store.begin();
  let committed = false;
  try {
    if (!Number.isSafeInteger(total) || total > maxCells)
      throw new RangeError('Sediment step cell limit exceeded');
    if (world.revision >= Number.MAX_SAFE_INTEGER) throw new Error('World revisions exhausted');
    if (!world.materials.hasSedimentDynamics) {
      if (!scheduler.complete(lease)) {
        txn.rollback();
        return false;
      }
      committed = true;
      world.markStateChanged();
      txn.commit();
      return true;
    }
    const registered = new Set(lease.regions.map(key));
    const inGroup = (p: VoxelCoord) =>
      p.every(Number.isSafeInteger) &&
      registered.has(key(p.map((v) => Math.floor(v / size)) as unknown as VoxelCoord));
    const locate = (p: VoxelCoord) => {
      const coord = p.map((v) => Math.floor(v / size)) as unknown as VoxelCoord,
        l = p.map((v, i) => v - coord[i]! * size);
      return { coord, index: l[0]! + size * (l[1]! + size * l[2]!) };
    };
    const changes = new Map<string, { position: VoxelCoord; cell: VoxelCell }>();
    const read = (p: VoxelCoord): VoxelCell => changes.get(key(p))?.cell ?? world.sampleCell(p);
    const original = (p: VoxelCoord) => world.sampleCell(p);
    const write = (p: VoxelCoord, cell: VoxelCell) => changes.set(key(p), { position: p, cell });
    const availableRemoval = (p: VoxelCoord, cell: VoxelCell) => {
      if (
        !world.allowsSolidChange(
          p,
          cell.occupancy === 1
            ? { materialId: 0, occupancy: 0, compaction: 0 }
            : { ...cell, occupancy: cell.occupancy - 1 }
        )
      )
        return 0;
      const held = liquid.getPoreCell(p).amount;
      if (held === 0) return cell.occupancy;
      const porosity = world.materials.effective(cell.materialId, cell.compaction).porosity;
      if (porosity <= 0) return 0;
      let units = Math.max(
        0,
        Math.min(cell.occupancy, Math.floor(cell.occupancy - (held * 255) / porosity))
      );
      while (
        units > 0 &&
        held > poreProperties(world, { ...cell, occupancy: cell.occupancy - units }).capacity
      )
        units--;
      return units;
    };
    const availableAddition = (p: VoxelCoord, cell: VoxelCell) => {
      const free = liquid.getCell(p).amount;
      let units = Math.max(
        0,
        Math.min(255 - cell.occupancy, Math.floor((1 - free) * 255) - cell.occupancy)
      );
      while (units > 0 && free > 1 - (cell.occupancy + units) / 255) units--;
      return units;
    };
    const next: SedimentDebts = {
      erosion: new Map(debts.erosion),
      settling: new Map(debts.settling),
      granular: new Map(debts.granular)
    };
    const accumulate = (map: Map<string, number>, id: string, rate: number) => {
      if (
        !map.has(id) &&
        next.erosion.size + next.settling.size + next.granular.size >= maxDebtEntries
      )
        throw new Error('Sediment debt limit reached');
      const value = (map.get(id) ?? 0) + rate * liquid.stepSeconds;
      if (!Number.isFinite(value)) throw new RangeError('Non-finite sediment rate');
      const limited = Math.min(255, value);
      map.set(id, limited);
      return Math.floor(limited);
    };
    const consume = (map: Map<string, number>, id: string, units: number) => {
      const value = (map.get(id) ?? 0) - units;
      if (value > 0) map.set(id, value);
      else map.delete(id);
    };
    const eachCell = (
      visit: (p: VoxelCoord, coord: VoxelCoord, index: number) => void,
      indices?: readonly number[]
    ) => {
      if (indices) {
        for (const global of indices) {
          const r = Math.floor(global / count),
            index = global % count,
            coord = lease.regions[r]!;
          const x = index % size,
            y = Math.floor(index / size) % size,
            z = Math.floor(index / (size * size));
          visit([coord[0] * size + x, coord[1] * size + y, coord[2] * size + z], coord, index);
        }
        return;
      }
      for (let r = 0; r < lease.regions.length; r++) {
        const coord = lease.regions[r]!;
        for (let z = 0; z < size; z++)
          for (let y = 0; y < size; y++)
            for (let x = 0; x < size; x++) {
              visit(
                [coord[0] * size + x, coord[1] * size + y, coord[2] * size + z],
                coord,
                x + size * (y + size * z)
              );
            }
      }
    };
    // Erode only where an adjacent free-liquid cell has sufficient measured flow.
    if (world.materials.hasErosion) {
      const free: number[] = [];
      for (let r = 0; r < lease.regions.length; r++)
        for (const index of liquid.activeFreeIndices(lease.regions[r]!))
          free.push(r * count + index);
      const candidates = neighborCellIndices(
        size,
        lease.regions,
        positiveRegionNeighbors(lease.regions),
        free,
        false
      );
      eachCell((p) => {
        const cell = read(p);
        if (!cell.occupancy) return;
        const material = world.materials.get(cell.materialId),
          config = material.erosion;
        if (!config || !config.rate) return;
        let target: VoxelCoord | undefined,
          speed = config.threshold;
        for (const offset of neighbors) {
          const q = add(p, offset);
          if (!inGroup(q)) continue;
          const water = liquid.getPrimaryCell(q),
            magnitude = Math.hypot(...water.flow);
          if (water.amount > 0 && magnitude > speed) {
            speed = magnitude;
            target = q;
          }
        }
        if (!target) return;
        const debtKey = `${key(p)}:${cell.materialId}`;
        const units = Math.min(
          accumulate(next.erosion, debtKey, config.rate * Math.min(1, speed - config.threshold)),
          availableRemoval(p, cell)
        );
        if (units < 1) return;
        const density = world.materials.effective(cell.materialId, cell.compaction).density,
          unitMass = density / 255;
        if (!Number.isFinite(unitMass) || unitMass <= 0)
          throw new Error('Invalid sediment unit mass');
        const mass = units * unitMass,
          t = locate(target);
        if (!Number.isFinite(mass) || mass <= 0) throw new Error('Invalid eroded mass');
        txn.add(t.coord, t.index, cell.materialId, mass);
        const occupancy = cell.occupancy - units;
        write(
          p,
          occupancy ? { ...cell, occupancy } : { materialId: 0, occupancy: 0, compaction: 0 }
        );
        consume(next.erosion, debtKey, units);
      }, candidates);
    }
    // Settle toward local gravity only when the target has capacity and compatible material.
    if (
      world.materials.hasSettling &&
      lease.regions.some((coord) => (txn.fields(coord)?.size ?? 0) > 0)
    ) {
      const candidates = occupiedComponentIndices(txn, lease.regions, count);
      eachCell((p, coord, index) => {
        const fields = txn.fields(coord);
        if (!fields) return;
        const down = downward(liquid, p);
        if (!down) return;
        const destination = add(p, down);
        if (!inGroup(destination)) return;
        const speed = Math.hypot(...liquid.getPrimaryCell(p).flow);
        for (const [materialId] of fields) {
          const config = world.materials.get(materialId).erosion;
          if (!config || !config.settlingRate || speed > config.threshold) continue;
          const amount = txn.get(coord, index, materialId);
          if (!amount) continue;
          const target = read(destination),
            old = original(destination);
          if (
            (target.materialId && target.materialId !== materialId) ||
            (old.materialId && old.materialId !== materialId)
          )
            continue;
          const compaction = target.occupancy ? target.compaction : 0;
          const density = world.materials.effective(materialId, compaction).density,
            unitMass = density / 255;
          if (!Number.isFinite(unitMass) || unitMass <= 0)
            throw new Error('Invalid sediment unit mass');
          const debtKey = `${key(p)}:${materialId}`;
          let units = Math.min(
            accumulate(next.settling, debtKey, config.settlingRate),
            availableAddition(destination, target),
            Math.floor(amount / unitMass)
          );
          while (units > 0 && units * unitMass > amount) units--;
          if (units < 1) continue;
          txn.remove(coord, index, materialId, units * unitMass);
          write(destination, { materialId, occupancy: target.occupancy + units, compaction });
          consume(next.settling, debtKey, units);
        }
      }, candidates);
    }
    // Granular solids move only along the dominant local gravity axis, conserving material and compaction.
    if (world.materials.hasGranular) {
      const granular: number[] = [];
      for (let r = 0; r < lease.regions.length; r++)
        for (const index of world.granularIndices(lease.regions[r]!))
          granular.push(r * count + index);
      granular.sort((a, b) => a - b);
      eachCell((p) => {
        const cell = read(p),
          initial = original(p);
        if (!cell.occupancy || !initial.occupancy) return;
        const config = world.materials.get(cell.materialId).granular;
        if (!config || !config.rate) return;
        const down = downward(liquid, p);
        if (!down) return;
        const destination = add(p, down);
        if (!inGroup(destination)) return;
        const target = read(destination),
          old = original(destination);
        if (
          (target.materialId &&
            (target.materialId !== cell.materialId || target.compaction !== cell.compaction)) ||
          (old.materialId && old.materialId !== cell.materialId)
        )
          return;
        const debtKey = `${key(p)}:${cell.materialId}`;
        const units = Math.min(
          accumulate(next.granular, debtKey, config.rate),
          availableRemoval(p, cell),
          availableAddition(destination, target),
          initial.occupancy
        );
        if (units < 1) return;
        const occupancy = cell.occupancy - units;
        write(
          p,
          occupancy ? { ...cell, occupancy } : { materialId: 0, occupancy: 0, compaction: 0 }
        );
        write(destination, {
          materialId: cell.materialId,
          occupancy: target.occupancy + units,
          compaction: cell.compaction
        });
        consume(next.granular, debtKey, units);
      }, granular);
    }
    const apply = world.prepareSolidBatch([...changes.values()]);
    if (!scheduler.complete(lease)) {
      txn.rollback();
      return false;
    }
    committed = true;
    apply();
    if (!changes.size) world.markStateChanged();
    txn.commit();
    commitDebts(next);
    return true;
  } catch (error) {
    if (!committed) {
      txn.rollback();
      scheduler.retry(lease);
    }
    throw error;
  }
}

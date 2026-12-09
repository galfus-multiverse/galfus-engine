import type { LiquidSimulation } from './liquid';
import { poreProperties } from './liquid-pore';
import type { SoluteRule } from './solute';
import { occupiedComponentIndices, SedimentStore } from './sediment-store';
import { neighborCellIndices, positiveRegionNeighbors } from './region-neighbors';
import type { PlanetScheduler, RegionStepLease } from './scheduler';
import type { VoxelCell, VoxelCoord } from './types';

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
function down(liquid: LiquidSimulation, p: VoxelCoord): VoxelCoord | undefined {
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
  const d: [number, number, number] = [0, 0, 0];
  d[axis] = Math.sign(v[axis]!);
  return d;
}

/** Quantized dissolution and precipitation of registered solids into free liquid. */
export function runSoluteStep(
  liquid: LiquidSimulation,
  store: SedimentStore,
  rules: ReadonlyMap<number, SoluteRule>,
  phase: 'primary' | 'secondary',
  scheduler: PlanetScheduler,
  lease: RegionStepLease,
  maxCells: number,
  maxDebts: number,
  debts: Map<string, number>,
  commitDebts: (next: Map<string, number>) => void
): boolean {
  if (!scheduler.isCurrent(lease)) {
    scheduler.complete(lease);
    return false;
  }
  const world = liquid.world,
    size = world.chunkSize,
    total = size ** 3 * lease.regions.length,
    txn = store.begin();
  let committed = false;
  try {
    if (!Number.isSafeInteger(total) || total > maxCells)
      throw new RangeError('Solute step cell limit exceeded');
    if (world.revision >= Number.MAX_SAFE_INTEGER) throw new Error('World revisions exhausted');
    if (![...rules.values()].some((rule) => rule.dissolveRate > 0 || rule.precipitateRate > 0)) {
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
    const changes = new Map<string, { position: VoxelCoord; cell: VoxelCell }>(),
      next = new Map(debts);
    const read = (p: VoxelCoord) => changes.get(key(p))?.cell ?? world.sampleCell(p);
    const write = (p: VoxelCoord, cell: VoxelCell) => changes.set(key(p), { position: p, cell });
    const count = size ** 3;
    const each = (
      fn: (p: VoxelCoord, coord: VoxelCoord, index: number) => void,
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
          fn([coord[0] * size + x, coord[1] * size + y, coord[2] * size + z], coord, index);
        }
        return;
      }
      for (let r = 0; r < lease.regions.length; r++) {
        const coord = lease.regions[r]!;
        for (let z = 0; z < size; z++)
          for (let y = 0; y < size; y++)
            for (let x = 0; x < size; x++) {
              fn(
                [coord[0] * size + x, coord[1] * size + y, coord[2] * size + z],
                coord,
                x + size * (y + size * z)
              );
            }
      }
    };
    const accrue = (id: string, rate: number) => {
      if (!next.has(id) && next.size >= maxDebts) throw new Error('Solute debt limit reached');
      const value = (next.get(id) ?? 0) + rate * liquid.stepSeconds;
      if (!Number.isFinite(value)) throw new RangeError('Non-finite solute rate');
      next.set(id, Math.min(255, value));
      return Math.floor(Math.min(255, value));
    };
    const consume = (id: string, units: number) => {
      const value = (next.get(id) ?? 0) - units;
      if (value > 0) next.set(id, value);
      else next.delete(id);
    };
    if ([...rules.values()].some((rule) => rule.dissolveRate > 0)) {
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
      each((p) => {
        const solid = read(p),
          rule = rules.get(solid.materialId);
        if (!solid.occupancy || !rule?.dissolveRate) return;
        const unit = world.materials.effective(solid.materialId, solid.compaction).density / 255;
        if (!Number.isFinite(unit) || unit <= 0) throw new Error('Invalid solute unit mass');
        let target: VoxelCoord | undefined,
          room = 0;
        for (const offset of neighbors) {
          const q = add(p, offset);
          if (!inGroup(q)) continue;
          const loc = locate(q),
            water = phase === 'primary' ? liquid.getPrimaryAmount(q) : liquid.getSecondaryAmount(q),
            available = rule.solubility * water - txn.get(loc.coord, loc.index, solid.materialId);
          if (available >= unit) {
            target = q;
            room = available;
            break;
          }
        }
        if (!target) return;
        const held = liquid.getPoreCell(p).amount;
        let removable = solid.occupancy;
        if (held > 0) {
          const porosity = world.materials.effective(solid.materialId, solid.compaction).porosity;
          removable =
            porosity > 0 ? Math.max(0, Math.floor(solid.occupancy - (held * 255) / porosity)) : 0;
          while (
            removable > 0 &&
            held >
              poreProperties(world, { ...solid, occupancy: solid.occupancy - removable }).capacity
          )
            removable--;
        }
        if (
          removable > 0 &&
          !world.allowsSolidChange(
            p,
            solid.occupancy === 1
              ? { materialId: 0, occupancy: 0, compaction: 0 }
              : { ...solid, occupancy: solid.occupancy - 1 }
          )
        )
          removable = 0;
        const debt = `d:${key(p)}:${solid.materialId}`;
        let units = Math.min(accrue(debt, rule.dissolveRate), removable, Math.floor(room / unit));
        while (units > 0 && units * unit > room) units--;
        if (units < 1) return;
        const loc = locate(target);
        txn.add(loc.coord, loc.index, solid.materialId, units * unit);
        const occupancy = solid.occupancy - units;
        write(
          p,
          occupancy ? { ...solid, occupancy } : { materialId: 0, occupancy: 0, compaction: 0 }
        );
        consume(debt, units);
      }, candidates);
    }
    if (
      [...rules.values()].some((rule) => rule.precipitateRate > 0) &&
      lease.regions.some((coord) => (txn.fields(coord)?.size ?? 0) > 0)
    ) {
      const candidates = occupiedComponentIndices(txn, lease.regions, count);
      each((p, coord, index) => {
        const fields = txn.fields(coord),
          direction = down(liquid, p);
        if (!fields || !direction) return;
        const dest = add(p, direction);
        if (!inGroup(dest)) return;
        for (const [id] of fields) {
          const rule = rules.get(id);
          if (!rule?.precipitateRate) continue;
          const amount = txn.get(coord, index, id),
            excess =
              amount -
              rule.solubility *
                (phase === 'primary' ? liquid.getPrimaryAmount(p) : liquid.getSecondaryAmount(p));
          if (excess <= 0) continue;
          const solid = read(dest),
            original = world.sampleCell(dest);
          if (
            (solid.materialId && solid.materialId !== id) ||
            (original.materialId && original.materialId !== id)
          )
            continue;
          const compaction = solid.occupancy ? solid.compaction : 0,
            unit = world.materials.effective(id, compaction).density / 255;
          if (!Number.isFinite(unit) || unit <= 0) throw new Error('Invalid solute unit mass');
          const free = liquid.getCell(dest).amount;
          let space = Math.max(
            0,
            Math.min(255 - solid.occupancy, Math.floor((1 - free) * 255) - solid.occupancy)
          );
          while (space > 0 && free > 1 - (solid.occupancy + space) / 255) space--;
          const debt = `p:${key(p)}:${id}`;
          let units = Math.min(
            accrue(debt, rule.precipitateRate),
            space,
            Math.floor(excess / unit)
          );
          while (units > 0 && units * unit > excess) units--;
          if (units < 1) continue;
          txn.remove(coord, index, id, units * unit);
          write(dest, { materialId: id, occupancy: solid.occupancy + units, compaction });
          consume(debt, units);
        }
      }, candidates);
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

import type { LiquidTransfer, PorousTransport, PreparedTransport } from './liquid-transport';
import { SedimentStore, type SedimentTransaction } from './sediment-store';
import type { VoxelCoord } from './types';

interface CellRef {
  readonly coord: VoxelCoord;
  readonly index: number;
}

/** Advect dissolved masses through the same committed free and pore liquid transfers. */
export function prepareSoluteTransport(
  freeStore: SedimentStore,
  poreStore: SedimentStore,
  regions: readonly VoxelCoord[],
  initialFree: Float64Array,
  transfers: readonly LiquidTransfer[],
  porous?: PorousTransport,
  acceptsPore?: (material: number, coord: VoxelCoord, index: number) => boolean
): PreparedTransport {
  const free = freeStore.begin(),
    pore = poreStore.begin(),
    count = freeStore.world.chunkSize ** 3;
  const cell = (index: number): CellRef => ({
    coord: regions[Math.floor(index / count)]!,
    index: index % count
  });
  const move = (
    src: CellRef,
    dst: CellRef,
    source: SedimentTransaction,
    target: SedimentTransaction,
    initial: ReadonlyMap<number, number>,
    water: number,
    volume: number,
    destinationPore = false
  ) => {
    if (water <= 0) return;
    for (const [material, prior] of initial) {
      if (destinationPore && acceptsPore && !acceptsPore(material, dst.coord, dst.index)) continue;
      const available = source.get(src.coord, src.index, material),
        amount = Math.min((prior * volume) / water, available);
      if (amount <= 0) continue;
      const previous = target.get(dst.coord, dst.index, material);
      if (available - amount === available || previous + amount === previous) continue;
      source.remove(src.coord, src.index, material, amount);
      target.add(dst.coord, dst.index, material, amount);
    }
  };
  try {
    const initialFreeByCell = new Map<number, ReadonlyMap<number, number>>();
    for (const transfer of transfers) {
      const src = cell(transfer.source),
        dst = cell(transfer.destination);
      let initial = initialFreeByCell.get(transfer.source);
      if (!initial) {
        const fields = freeStore.find(src.coord),
          values = new Map<number, number>();
        if (fields)
          for (const [id, field] of fields) if (field[src.index]) values.set(id, field[src.index]!);
        initial = values;
        initialFreeByCell.set(transfer.source, initial);
      }
      if (!initial.size) continue;
      move(src, dst, free, free, initial, initialFree[transfer.source]!, transfer.volume);
    }
    if (porous) {
      // Freeze each source composition at the start of porous exchange; incoming solute is not moved twice.
      const initialFree = new Map<number, ReadonlyMap<number, number>>();
      const initialPore = new Map<number, ReadonlyMap<number, number>>();
      for (const transfer of porous.transfers) {
        const src = cell(transfer.source),
          initial = transfer.sourcePore ? initialPore : initialFree;
        if (initial.has(transfer.source)) continue;
        const fields = (transfer.sourcePore ? pore : free).fields(src.coord),
          values = new Map<number, number>();
        if (fields)
          for (const [material, field] of fields)
            if (field[src.index]) values.set(material, field[src.index]!);
        initial.set(transfer.source, values);
      }
      for (const transfer of porous.transfers) {
        const src = cell(transfer.source),
          dst = cell(transfer.destination),
          initial = transfer.sourcePore ? initialPore : initialFree;
        const water = (transfer.sourcePore ? porous.initialPore : porous.initialFree)[
          transfer.source
        ]!;
        move(
          src,
          dst,
          transfer.sourcePore ? pore : free,
          transfer.destinationPore ? pore : free,
          initial.get(transfer.source)!,
          water,
          transfer.volume,
          transfer.destinationPore
        );
      }
    }
    return {
      commit: () => {
        free.commit();
        pore.commit();
      },
      rollback: () => {
        free.rollback();
        pore.rollback();
      }
    };
  } catch (error) {
    free.rollback();
    pore.rollback();
    throw error;
  }
}

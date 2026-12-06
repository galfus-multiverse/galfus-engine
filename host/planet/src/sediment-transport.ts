import type { LiquidTransfer, PreparedTransport } from './liquid-transport';
import { SedimentStore } from './sediment-store';
import type { VoxelCoord } from './types';

/** Carry each material in proportion to the accepted free-liquid transfer. */
export function prepareSedimentTransport(
  store: SedimentStore,
  regions: readonly VoxelCoord[],
  initialFree: Float64Array,
  transfers: readonly LiquidTransfer[]
): PreparedTransport {
  const transaction = store.begin(),
    count = store.world.chunkSize ** 3;
  try {
    for (const transfer of transfers) {
      const sr = Math.floor(transfer.source / count),
        dr = Math.floor(transfer.destination / count);
      const source = regions[sr]!,
        destination = regions[dr]!,
        si = transfer.source % count,
        di = transfer.destination % count;
      const initialWater = initialFree[transfer.source]!;
      if (initialWater <= 0) continue;
      const fields = store.find(source);
      if (!fields) continue;
      for (const [material, values] of fields) {
        const initial = values[si]!;
        if (!initial) continue;
        const available = transaction.get(source, si, material);
        const amount = Math.min((initial * transfer.volume) / initialWater, available);
        if (amount <= 0) continue;
        const previous = transaction.get(destination, di, material);
        if (available - amount === available || previous + amount === previous) continue;
        transaction.remove(source, si, material, amount);
        transaction.add(destination, di, material, amount);
      }
    }
    return { commit: () => transaction.commit(), rollback: () => transaction.rollback() };
  } catch (error) {
    transaction.rollback();
    throw error;
  }
}

import { SedimentStore, type SedimentTransaction } from './sediment-store';
import type {
  LiquidTransfer,
  PhasePrepared,
  PoreTransfer,
  PorousTransport
} from './liquid-transport';
import type { VoxelCoord } from './types';

export const SECONDARY = 1;
export const DISPERSED = 2;

/** Stage the actual phase composition of accepted bulk and pore transfers. */
export function prepareImmiscibleTransport(
  freeStore: SedimentStore,
  poreStore: SedimentStore,
  regions: readonly VoxelCoord[],
  initialFree: Float64Array,
  transfers: readonly LiquidTransfer[],
  finalFree: Float64Array,
  porous: PorousTransport | undefined,
  finalPore: Float64Array | undefined,
  primaryViscosity: number,
  secondaryViscosity: number
): PhasePrepared {
  const free = freeStore.begin(),
    pore = poreStore.begin(),
    count = freeStore.world.chunkSize ** 3;
  const cell = (i: number) => ({ coord: regions[Math.floor(i / count)]!, index: i % count });
  const snapshot = (store: SedimentTransaction, total: Float64Array, material: number) => {
    const result = new Float64Array(total.length);
    for (let r = 0; r < regions.length; r++) {
      const values = store.fields(regions[r]!)?.get(material);
      if (values) result.set(values, r * count);
    }
    return result;
  };
  const primaryTransfers: LiquidTransfer[] = [],
    secondaryTransfers: LiquidTransfer[] = [];
  try {
    const oil = snapshot(free, initialFree, SECONDARY),
      dispersion = snapshot(free, initialFree, DISPERSED);
    const initialPrimary = initialFree.map((value, i) => value - oil[i]!);
    const oilRemaining = oil.slice(),
      primaryRemaining = initialPrimary.slice();
    const move = (
      src: number,
      dst: number,
      volume: number,
      source: SedimentTransaction,
      target: SedimentTransaction,
      initialOil: Float64Array,
      initialDispersion: Float64Array,
      remainingOil: Float64Array,
      remainingPrimary: Float64Array,
      secondaryAllowed = true
    ): number => {
      const a = cell(src),
        b = cell(dst),
        totalOil = initialOil[src]!,
        totalPrimary = remainingPrimary[src]!;
      const oilWeight = remainingOil[src]! / secondaryViscosity;
      const primaryWeight = totalPrimary / primaryViscosity;
      const desired =
        oilWeight + primaryWeight ? (volume * oilWeight) / (oilWeight + primaryWeight) : 0;
      let secondary = secondaryAllowed
        ? Math.min(remainingOil[src]!, Math.max(volume - remainingPrimary[src]!, desired))
        : 0;
      if (volume - secondary > remainingPrimary[src]! + 1e-15)
        throw new Error('Filtered pore transfer exceeds primary inventory');
      const sourceOil = source.get(a.coord, a.index, SECONDARY),
        targetOil = target.get(b.coord, b.index, SECONDARY);
      if (
        secondary > 0 &&
        (sourceOil - secondary === sourceOil || targetOil + secondary === targetOil)
      ) {
        if (volume > remainingPrimary[src]!)
          throw new Error('Phase transfer exceeds numeric precision');
        secondary = 0;
      }
      const primary = volume - secondary;
      if (secondary > 0) {
        let dispersed = Math.min(
          source.get(a.coord, a.index, DISPERSED),
          totalOil ? (secondary * initialDispersion[src]!) / totalOil : 0
        );
        const fromDispersion = source.get(a.coord, a.index, DISPERSED),
          toDispersion = target.get(b.coord, b.index, DISPERSED);
        if (
          fromDispersion - dispersed === fromDispersion ||
          toDispersion + dispersed === toDispersion
        )
          dispersed = 0;
        source.remove(a.coord, a.index, SECONDARY, secondary);
        target.add(b.coord, b.index, SECONDARY, secondary);
        if (dispersed > 0) {
          source.remove(a.coord, a.index, DISPERSED, dispersed);
          target.add(b.coord, b.index, DISPERSED, dispersed);
        }
      }
      remainingOil[src]! -= secondary;
      remainingPrimary[src]! -= primary;
      return primary;
    };
    for (const transfer of transfers) {
      const primary = move(
        transfer.source,
        transfer.destination,
        transfer.volume,
        free,
        free,
        oil,
        dispersion,
        oilRemaining,
        primaryRemaining
      );
      if (primary > 0) primaryTransfers.push({ ...transfer, volume: primary });
      if (transfer.volume - primary > 0)
        secondaryTransfers.push({ ...transfer, volume: transfer.volume - primary });
    }
    const secondaryAfterFree = snapshot(free, initialFree, SECONDARY);
    const initialSecondaryPore = snapshot(pore, initialFree, SECONDARY);
    let primaryPorous: PorousTransport | undefined, secondaryPorous: PorousTransport | undefined;
    let resumed = false;
    const processPorous = (exchange: PorousTransport) => {
      const porous = exchange;
      const freeOil = snapshot(free, porous.initialFree, SECONDARY),
        poreOil = snapshot(pore, porous.initialPore, SECONDARY);
      const freeDisp = snapshot(free, porous.initialFree, DISPERSED),
        poreDisp = snapshot(pore, porous.initialPore, DISPERSED);
      const freePrimary = porous.initialFree.map((value, i) => value - freeOil[i]!);
      const porePrimary = porous.initialPore.map((value, i) => value - poreOil[i]!);
      const remainingFreeOil = freeOil.slice(),
        remainingPoreOil = poreOil.slice();
      const remainingFreePrimary = freePrimary.slice(),
        remainingPorePrimary = porePrimary.slice();
      const poreTransfers: PoreTransfer[] = [],
        secondaryPoreTransfers: PoreTransfer[] = [];
      for (const transfer of porous.transfers) {
        const fromPore = transfer.sourcePore;
        const primary = move(
          transfer.source,
          transfer.destination,
          transfer.volume,
          fromPore ? pore : free,
          transfer.destinationPore ? pore : free,
          fromPore ? poreOil : freeOil,
          fromPore ? poreDisp : freeDisp,
          fromPore ? remainingPoreOil : remainingFreeOil,
          fromPore ? remainingPorePrimary : remainingFreePrimary,
          transfer.secondaryAllowed !== false
        );
        if (primary > 0) poreTransfers.push({ ...transfer, volume: primary });
        if (transfer.volume - primary > 0)
          secondaryPoreTransfers.push({ ...transfer, volume: transfer.volume - primary });
      }
      primaryPorous = {
        initialFree: freePrimary,
        initialPore: porePrimary,
        transfers: poreTransfers
      };
      secondaryPorous = {
        initialFree: freeOil,
        initialPore: poreOil,
        transfers: secondaryPoreTransfers
      };
    };
    const validate = (finalFree: Float64Array, finalPore: Float64Array | undefined) => {
      for (let r = 0; r < regions.length; r++) {
        const freeFields = free.fields(regions[r]!),
          poreFields = pore.fields(regions[r]!);
        const freeOil = freeFields?.get(SECONDARY),
          poreOil = poreFields?.get(SECONDARY);
        const freeDisp = freeFields?.get(DISPERSED),
          poreDisp = poreFields?.get(DISPERSED);
        for (let local = 0; local < count; local++) {
          const i = r * count + local,
            oilFree = freeOil?.[local] ?? 0,
            oilPore = poreOil?.[local] ?? 0;
          if (
            oilFree > finalFree[i]! + 1e-12 ||
            oilPore > (finalPore?.[i] ?? 0) + 1e-12 ||
            (freeDisp?.[local] ?? 0) > oilFree + 1e-12 ||
            (poreDisp?.[local] ?? 0) > oilPore + 1e-12
          )
            throw new Error('Invalid phase composition after liquid transfer');
        }
      }
    };
    if (porous) {
      processPorous(porous);
      resumed = true;
    }
    validate(finalFree, finalPore);
    return {
      initialPrimary,
      initialSecondary: oil,
      secondaryAfterFree,
      initialSecondaryPore,
      primaryTransfers,
      secondaryTransfers,
      get primaryPorous() {
        return primaryPorous;
      },
      get secondaryPorous() {
        return secondaryPorous;
      },
      resume: (exchange, freeFinal, poreFinal) => {
        if (resumed) throw new Error('Phase transport already resumed');
        resumed = true;
        processPorous(exchange);
        validate(freeFinal, poreFinal);
      },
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

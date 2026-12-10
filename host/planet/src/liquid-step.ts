import { faceGravity } from './liquid-gravity';
import { computePorousExchange } from './liquid-porous';
import { createLateralPressure } from './liquid-pressure';
import { neighborCellIndices, occupiedFaceMask, positiveRegionNeighbors } from './region-neighbors';
import type { LiquidSimulation } from './liquid';
import type { PlanetScheduler, RegionStepLease } from './scheduler';
import type { VoxelCoord } from './types';
import type {
  LiquidPhaseTransport,
  LiquidTransfer,
  LiquidTransport,
  PhasePrepared,
  PorousTransport,
  PreparedTransport
} from './liquid-transport';

interface ChunkAccess {
  readonly amount: Float64Array;
  readonly flow: Float32Array;
  readonly active: Set<number>;
  surfaceRevision: number;
  readonly pore?: Float64Array;
}
interface Store {
  readonly transports: readonly LiquidTransport[];
  readonly phase?: LiquidPhaseTransport;
  find(coord: VoxelCoord): ChunkAccess | undefined;
  create(coord: VoxelCoord): ChunkAccess;
  createPore(coord: VoxelCoord): Float64Array;
  removeEmptyPore(coord: VoxelCoord): void;
  releaseEmpty(coord: VoxelCoord): boolean;
  record(cells: number, candidates: number, ms: number, bytes: number): void;
}

/** Prepare all transfers from a snapshot, then acknowledge the lease and publish synchronously. */
export function runLiquidStep(
  liquid: LiquidSimulation,
  scheduler: PlanetScheduler,
  lease: RegionStepLease,
  store: Store
): boolean {
  if (!scheduler.isCurrent(lease)) {
    scheduler.complete(lease);
    return false;
  }
  const start = performance.now();
  const world = liquid.world,
    size = world.chunkSize,
    count = size ** 3;
  const total = count * lease.regions.length;
  const created: VoxelCoord[] = [];
  const createdPores: VoxelCoord[] = [];
  const transfers: LiquidTransfer[] | undefined =
    store.transports.length || store.phase ? [] : undefined;
  const prepared: PreparedTransport[] = [];
  let committed = false;
  try {
    if (!Number.isSafeInteger(total) || total > liquid.maxCellsPerStep)
      throw new RangeError('Liquid step cell limit exceeded');
    if (world.revision >= Number.MAX_SAFE_INTEGER) throw new Error('World revisions exhausted');
    const masses = new Float64Array(total),
      caps = new Float64Array(total);
    const outgoing = new Float64Array(total),
      incoming = new Float64Array(total);
    const remaining = new Float64Array(total),
      room = new Float64Array(total),
      received = new Float64Array(total);
    const fx = new Float64Array(total),
      fy = new Float64Array(total),
      fz = new Float64Array(total);
    const next = new Float64Array(total);
    let poreMass: Float64Array | undefined,
      poreCaps: Float64Array | undefined,
      permeability: Float64Array | undefined;
    let hasPermeablePores = false;
    const properties = new Map<number, { porosity: number; permeability: number }>();
    const regionNeighbors = positiveRegionNeighbors(lease.regions);
    const strides = [1, size, size * size];
    const occupied: number[] = [];
    for (let r = 0; r < lease.regions.length; r++)
      for (const index of store.find(lease.regions[r]!)?.active ?? [])
        occupied.push(r * count + index);
    // Dense regions are cheaper to scan than to build and sort sparse neighborhood sets.
    const dense = occupied.length * 16 >= total;
    const firstRing = dense
      ? Array.from({ length: total }, (_, i) => i)
      : neighborCellIndices(size, lease.regions, regionNeighbors, occupied);
    // Free flow can wet a neighbor, which can then exchange with an adjacent pore in this step.
    const candidates = dense
      ? firstRing
      : neighborCellIndices(size, lease.regions, regionNeighbors, firstRing);
    const stepMobility = liquid.stepSeconds * liquid.mobility;
    const conductance = (viscosity: number) => Math.min(1 / 6, stepMobility / viscosity / 6);
    const freeRate = conductance(liquid.viscosity);
    const secondaryViscosity = store.phase?.secondaryViscosity ?? liquid.viscosity;
    const phaseRates =
      secondaryViscosity === liquid.viscosity ? undefined : new Float64Array(total);
    let snapshotRegion = -1;
    let snapshot: ReturnType<typeof world.getChunk> | undefined;
    let chunk: ChunkAccess | undefined;
    let secondary: Float64Array | undefined;
    for (const global of candidates) {
      const r = Math.floor(global / count),
        i = global % count,
        offset = r * count;
      if (r !== snapshotRegion) {
        const coord = lease.regions[r]!;
        snapshot = world.getChunk(coord);
        chunk = store.find(coord);
        secondary = phaseRates ? store.phase?.copySecondary(coord, false) : undefined;
        snapshotRegion = r;
      }
      const amount = chunk?.amount[i] ?? 0,
        capacity = 1 - snapshot!.occupancy[i]! / 255;
      if (!Number.isFinite(amount) || amount < 0 || amount > capacity)
        throw new Error('Invalid liquid capacity');
      masses[offset + i] = amount;
      if (phaseRates && amount) {
        const fraction = (secondary?.[i] ?? 0) / amount;
        phaseRates[offset + i] = conductance(
          Math.max(
            Number.MIN_VALUE,
            (1 - fraction) * liquid.viscosity + fraction * secondaryViscosity
          )
        );
      }
      caps[offset + i] = capacity;
      remaining[offset + i] = amount;
      room[offset + i] = capacity - amount;
      const occupancy = snapshot!.occupancy[i]!,
        held = chunk?.pore?.[i] ?? 0;
      if (occupancy > 0 || held !== 0) {
        if (!poreMass) {
          poreMass = new Float64Array(total);
          poreCaps = new Float64Array(total);
          permeability = new Float64Array(total);
        }
        const id = snapshot!.materials[i]!,
          compaction = snapshot!.compaction[i]!;
        if (!occupancy && held) throw new Error('Pore liquid without solid');
        const cacheKey = id * 256 + compaction;
        let prop = properties.get(cacheKey);
        if (!prop) {
          const effective = world.materials.effective(id, compaction);
          prop = { porosity: effective.porosity, permeability: effective.permeability };
          properties.set(cacheKey, prop);
        }
        const poreCapacity = (occupancy / 255) * prop.porosity;
        if (!Number.isFinite(held) || held < 0 || held > poreCapacity)
          throw new Error('Invalid pore capacity');
        poreMass[offset + i] = held;
        poreCaps![offset + i] = poreCapacity;
        permeability![offset + i] = prop.permeability;
        if (poreCapacity > 0 && prop.permeability > 0) hasPermeablePores = true;
      }
    }
    const lateralPressure = createLateralPressure(
      liquid,
      lease.regions,
      regionNeighbors,
      masses,
      caps
    );
    const directions = [fx, fy, fz];
    const faces = occupiedFaceMask(
      size,
      lease.regions,
      regionNeighbors,
      masses,
      undefined,
      occupied
    );
    const forEachFace = (visit: (a: number, b: number, axis: number, proposal: number) => void) => {
      for (const a of firstRing) {
        const r = Math.floor(a / count),
          index = a % count;
        const coord = lease.regions[r]!;
        const x = index % size,
          y = Math.floor(index / size) % size,
          z = Math.floor(index / (size * size));
        if (caps[a] === 0) continue;
        if (!faces[a]) continue;
        for (let axis = 0; axis < 3; axis++) {
          if (!(faces[a]! & (1 << axis))) continue;
          const local = axis === 0 ? x : axis === 1 ? y : z;
          const stride = strides[axis]!;
          let b = a + stride;
          if (local === size - 1) {
            const nr = regionNeighbors[r * 3 + axis]!;
            if (nr < 0) continue;
            b = nr * count + index - (size - 1) * stride;
          }
          if (caps[b] === 0) continue;
          if (masses[a] === 0 && masses[b] === 0) continue;
          const gravity = faceGravity(
            liquid.gravity,
            coord[0] * size + x,
            coord[1] * size + y,
            coord[2] * size + z,
            axis,
            world.cellSize
          );
          const drive =
            masses[a]! / caps[a]! -
            masses[b]! / caps[b]! +
            liquid.gravityScale * gravity +
            (lateralPressure?.(a, b, gravity) ?? 0);
          const proposal = drive * (phaseRates?.[drive > 0 ? a : b] ?? freeRate);
          if (!Number.isFinite(proposal)) throw new RangeError('Non-finite liquid transfer');
          if (proposal !== 0) visit(a, b, axis, proposal);
        }
      }
    };
    // Cache eligible proposals to avoid a second full region traversal. Bound the cache;
    // dense workloads fall back to recomputing from the unchanged snapshot.
    const cacheLimit = liquid.maxCachedFaces;
    const facesA: number[] = [],
      facesB: number[] = [],
      facesAxis: number[] = [],
      facesValue: number[] = [];
    let cacheFaces = cacheLimit > 0;
    forEachFace((a, b, axis, proposal) => {
      const src = proposal > 0 ? a : b,
        dst = proposal > 0 ? b : a;
      if (masses[src] === 0 || room[dst] === 0) return;
      if (cacheFaces) {
        if (facesA.length === cacheLimit) {
          cacheFaces = false;
          facesA.length = facesB.length = facesAxis.length = facesValue.length = 0;
        } else {
          facesA.push(a);
          facesB.push(b);
          facesAxis.push(axis);
          facesValue.push(proposal);
        }
      }
      const amount = Math.abs(proposal);
      outgoing[src]! += amount;
      incoming[dst]! += amount;
      if (!Number.isFinite(outgoing[src]) || !Number.isFinite(incoming[dst]))
        throw new RangeError('Liquid transfer sum overflow');
    });
    const applyFace = (a: number, b: number, axis: number, proposal: number) => {
      const src = proposal > 0 ? a : b,
        dst = proposal > 0 ? b : a;
      if (outgoing[src] === 0 || incoming[dst] === 0) return;
      const scaled =
        Math.abs(proposal) *
        Math.min(1, masses[src]! / outgoing[src]!, room[dst]! / incoming[dst]!);
      const transfer = Math.min(scaled, remaining[src]!, room[dst]!);
      if (transfer <= liquid.minTransfer) return;
      // Avoid transfers below the resolution of a unit-volume phase inventory.
      if (store.phase && transfer <= Number.EPSILON * 8) return;
      remaining[src]! -= transfer;
      room[dst]! -= transfer;
      received[dst]! += transfer;
      transfers?.push({ source: src, destination: dst, volume: transfer });
      const signed = proposal > 0 ? transfer : -transfer;
      directions[axis]![src]! += signed;
      directions[axis]![dst]! += signed;
    };
    if (cacheFaces) {
      for (let i = 0; i < facesA.length; i++)
        applyFace(facesA[i]!, facesB[i]!, facesAxis[i]!, facesValue[i]!);
    } else forEachFace(applyFace);
    for (const i of candidates) {
      next[i] = remaining[i]! + received[i]!;
      if (!Number.isFinite(next[i]) || next[i]! < 0 || next[i]! > caps[i]!)
        throw new Error('Liquid step exceeds cell capacity');
    }
    let phaseDraft: PhasePrepared | undefined;
    let nextPore: Float64Array | undefined,
      porousTransport: PorousTransport | undefined,
      porousWorkBytes = 0;
    if (poreMass && poreCaps && permeability && hasPermeablePores) {
      const captureTransfers =
        !!store.phase || store.transports.some((transport) => transport.needsPoreTransfers);
      const initialFree = captureTransfers ? next.slice() : undefined;
      let primaryAvailable: Float64Array | undefined;
      let phaseViscosity: Float64Array | undefined;
      if (store.phase) {
        phaseViscosity = new Float64Array(total * 2);
        for (let r = 0; r < lease.regions.length; r++) {
          const freeOil = store.phase.copySecondary(lease.regions[r]!, false);
          const poreOil = store.phase.copySecondary(lease.regions[r]!, true);
          for (let i = 0; i < count; i++) {
            const n = r * count + i,
              free = masses[n]!,
              pore = poreMass[n]!;
            const f = free ? (freeOil?.[i] ?? 0) / free : 0;
            const p = pore ? (poreOil?.[i] ?? 0) / pore : 0;
            phaseViscosity[n] = (1 - f) * liquid.viscosity + f * store.phase.secondaryViscosity;
            phaseViscosity[total + n] =
              (1 - p) * liquid.viscosity + p * store.phase.secondaryViscosity;
          }
        }
      }
      if (store.phase?.minPorePermeability) {
        phaseDraft = store.phase.prepare(
          lease.regions,
          masses,
          transfers!,
          next,
          undefined,
          poreMass
        );
        prepared.push(phaseDraft);
        primaryAvailable = new Float64Array(total * 2);
        for (const i of candidates) {
          primaryAvailable[i] = Math.max(0, next[i]! - phaseDraft.secondaryAfterFree[i]!);
          primaryAvailable[total + i] = Math.max(
            0,
            poreMass[i]! - phaseDraft.initialSecondaryPore[i]!
          );
        }
      }
      const result = computePorousExchange({
        liquid,
        regions: lease.regions,
        free: next,
        freeCapacity: caps,
        pore: poreMass,
        poreCapacity: poreCaps,
        permeability,
        phaseViscosity,
        primaryAvailable,
        minSecondaryPermeability: store.phase?.minPorePermeability ?? 0,
        captureTransfers,
        occupied: firstRing.filter((i) => next[i] !== 0 || poreMass![i] !== 0)
      });
      if (initialFree)
        porousTransport = { initialFree, initialPore: poreMass, transfers: result.transfers };
      next.set(result.free);
      nextPore = result.pore;
      porousWorkBytes = result.workBytes;
    }
    const phase =
      phaseDraft ??
      store.phase?.prepare(
        lease.regions,
        masses,
        transfers!,
        next,
        porousTransport,
        nextPore ?? poreMass
      );
    if (phaseDraft && porousTransport && nextPore)
      phaseDraft.resume(porousTransport, next, nextPore);
    if (phase && !phaseDraft) prepared.push(phase);
    for (const transport of store.transports) {
      if (transport.phase === 'secondary') {
        if (!phase) throw new Error('Secondary solvent requires immiscible liquid');
        prepared.push(
          transport.prepare(
            lease.regions,
            phase.initialSecondary,
            phase.secondaryTransfers,
            phase.secondaryPorous
          )
        );
      } else
        prepared.push(
          transport.prepare(
            lease.regions,
            phase?.initialPrimary ?? masses,
            phase?.primaryTransfers ?? transfers!,
            phase ? phase.primaryPorous : porousTransport
          )
        );
    }
    // Allocate destination buffers before acknowledging the lease; failure leaves the old state intact.
    const needFree = new Set<number>(),
      needPore = new Set<number>();
    for (const n of candidates) {
      const r = Math.floor(n / count);
      if (next[n] !== 0) needFree.add(r);
      if (nextPore?.[n]) needPore.add(r);
    }
    for (let r = 0; r < lease.regions.length; r++) {
      const coord = lease.regions[r]!;
      const hasFree = needFree.has(r),
        hasPore = needPore.has(r);
      if (!store.find(coord) && (hasFree || hasPore)) {
        store.create(coord);
        created.push(coord);
      }
      if (hasPore && !store.find(coord)?.pore) {
        store.createPore(coord);
        createdPores.push(coord);
      }
    }
    if (!scheduler.complete(lease)) {
      for (const transport of prepared) transport.rollback();
      for (const coord of createdPores) store.removeEmptyPore(coord);
      for (const coord of created) store.releaseEmpty(coord);
      return false;
    }
    committed = true;
    world.markStateChanged();
    for (const transport of prepared) transport.commit();
    for (const n of candidates) {
      const r = Math.floor(n / count),
        i = n % count;
      const chunk = store.find(lease.regions[r]!);
      if (!chunk) continue;
      const magnitude = Math.hypot(fx[n]!, fy[n]!, fz[n]!);
      const speed =
        next[n] === 0 || magnitude <= liquid.flowEpsilon * liquid.stepSeconds
          ? 0
          : Math.min(magnitude / liquid.stepSeconds, liquid.maxFlow);
      const vx = Math.fround(speed ? (fx[n]! / magnitude) * speed : 0),
        vy = Math.fround(speed ? (fy[n]! / magnitude) * speed : 0),
        vz = Math.fround(speed ? (fz[n]! / magnitude) * speed : 0);
      if (
        chunk.amount[i] !== next[n] ||
        chunk.flow[i * 3] !== vx ||
        chunk.flow[i * 3 + 1] !== vy ||
        chunk.flow[i * 3 + 2] !== vz
      )
        chunk.surfaceRevision = world.revision;
      chunk.amount[i] = next[n]!;
      chunk.flow[i * 3] = vx;
      chunk.flow[i * 3 + 1] = vy;
      chunk.flow[i * 3 + 2] = vz;
      if (nextPore && chunk.pore) chunk.pore[i] = nextPore[n]!;
      if (chunk.amount[i] || chunk.pore?.[i]) chunk.active.add(i);
      else chunk.active.delete(i);
    }
    // Includes the free-face mask; excludes JS arrays and some transport snapshots.
    store.record(
      total,
      candidates.length,
      performance.now() - start,
      total *
        (11 * 8 + 5 + (poreMass ? 24 : 0) + (lateralPressure ? 8 : 0) + (phaseRates ? 8 : 0)) +
        porousWorkBytes
    );
    return true;
  } catch (error) {
    if (!committed) {
      for (const transport of prepared) transport.rollback();
      for (const coord of createdPores) store.removeEmptyPore(coord);
      for (const coord of created) store.releaseEmpty(coord);
      scheduler.retry(lease);
    }
    throw error;
  }
}

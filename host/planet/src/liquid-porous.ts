import { faceGravity } from './liquid-gravity';
import { neighborCellIndices, occupiedFaceMask, positiveRegionNeighbors } from './region-neighbors';
import type { LiquidSimulation } from './liquid';
import type { VoxelCoord } from './types';
import type { PoreTransfer } from './liquid-transport';

interface PorousInput {
  readonly liquid: LiquidSimulation;
  readonly regions: readonly VoxelCoord[];
  readonly free: Float64Array;
  readonly freeCapacity: Float64Array;
  readonly pore: Float64Array;
  readonly poreCapacity: Float64Array;
  readonly permeability: Float64Array;
  readonly captureTransfers: boolean;
  readonly primaryAvailable?: Float64Array;
  readonly minSecondaryPermeability: number;
  readonly phaseViscosity?: Float64Array;
  /** Stable indices with free or pore liquid in this snapshot. */
  readonly occupied?: readonly number[];
}

/** Compute a conservative porous exchange from a stable post-free-flow snapshot. */
export function computePorousExchange(input: PorousInput): {
  free: Float64Array;
  pore: Float64Array;
  workBytes: number;
  transfers: PoreTransfer[];
} {
  const { liquid, regions, free, freeCapacity, pore, poreCapacity, permeability } = input;
  const n = free.length,
    size = liquid.world.chunkSize,
    count = size ** 3;
  const regionNeighbors = positiveRegionNeighbors(regions),
    strides = [1, size, size * size];
  const fallback: number[] = [];
  if (!input.occupied) for (let i = 0; i < n; i++) if (free[i] || pore[i]) fallback.push(i);
  const occupied = input.occupied ?? fallback;
  const faceCells =
    occupied.length * 16 >= n
      ? Array.from({ length: n }, (_, i) => i)
      : neighborCellIndices(size, regions, regionNeighbors, occupied);
  // No exchange is possible without wet cells or a permeable cell touching them.
  if (!occupied.length || !faceCells.some((i) => !!permeability[i]))
    return { free: free.slice(), pore: pore.slice(), workBytes: n * 16, transfers: [] };
  const mass = new Float64Array(n * 2),
    cap = new Float64Array(n * 2);
  mass.set(free);
  mass.set(pore, n);
  cap.set(freeCapacity);
  cap.set(poreCapacity, n);
  const outgoing = new Float64Array(n * 2),
    incoming = new Float64Array(n * 2);
  const remaining = mass.slice(),
    room = new Float64Array(n * 2),
    received = new Float64Array(n * 2);
  const transfers: PoreTransfer[] = [];
  for (const i of faceCells) {
    room[i] = cap[i]! - mass[i]!;
    room[n + i] = cap[n + i]! - mass[n + i]!;
  }
  const faces = occupiedFaceMask(size, regions, regionNeighbors, free, pore, occupied);
  const viscosity = input.phaseViscosity;
  const factor = Math.min(1 / 6, (liquid.stepSeconds * liquid.mobility) / liquid.viscosity / 6);
  const conductivity = (value: number) => value / (1 + value);
  const visitEdges = (visit: (a: number, b: number, proposal: number) => void) => {
    const edge = (a: number, b: number, coeff: number, gravity: number) => {
      if (!coeff || !cap[a] || !cap[b]) return;
      if (!mass[a] && !mass[b]) return;
      const raw = mass[a]! / cap[a]! - mass[b]! / cap[b]! + liquid.gravityScale * gravity;
      const source = raw > 0 ? a : b;
      const proposal =
        raw * factor * coeff * (viscosity ? liquid.viscosity / viscosity[source]! : 1);
      if (!Number.isFinite(proposal)) throw new RangeError('Non-finite porous transfer');
      if (proposal) visit(a, b, proposal);
    };
    for (const a of faceCells) {
      const r = Math.floor(a / count),
        index = a % count;
      const coord = regions[r]!;
      const x = index % size,
        y = Math.floor(index / size) % size,
        z = Math.floor(index / (size * size));
      const pa = conductivity(permeability[a]!);
      if (!faces[a]) continue;
      edge(a, n + a, pa, 0);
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
        if (!mass[a] && !mass[b] && !mass[n + a] && !mass[n + b]) continue;
        const pb = conductivity(permeability[b]!);
        if (!pa && !pb) continue;
        const gravity = faceGravity(
          liquid.gravity,
          coord[0] * size + x,
          coord[1] * size + y,
          coord[2] * size + z,
          axis,
          liquid.world.cellSize
        );
        edge(a, n + b, pb, gravity);
        edge(n + a, b, pa, gravity);
        edge(n + a, n + b, Math.min(pa, pb), gravity);
      }
    }
  };
  const cacheLimit = liquid.maxCachedFaces;
  const edgesA: number[] = [],
    edgesB: number[] = [],
    edgesValue: number[] = [];
  let cacheEdges = cacheLimit > 0;
  visitEdges((a, b, proposal) => {
    const src = proposal > 0 ? a : b,
      dst = proposal > 0 ? b : a;
    if (!mass[src] || !room[dst]) return;
    if (cacheEdges) {
      if (edgesA.length === cacheLimit) {
        cacheEdges = false;
        edgesA.length = edgesB.length = edgesValue.length = 0;
      } else {
        edgesA.push(a);
        edgesB.push(b);
        edgesValue.push(proposal);
      }
    }
    outgoing[src]! += Math.abs(proposal);
    incoming[dst]! += Math.abs(proposal);
    if (!Number.isFinite(outgoing[src]) || !Number.isFinite(incoming[dst]))
      throw new RangeError('Porous transfer sum overflow');
  });
  const applyEdge = (a: number, b: number, proposal: number) => {
    const src = proposal > 0 ? a : b,
      dst = proposal > 0 ? b : a;
    if (!outgoing[src] || !incoming[dst]) return;
    const scaled =
      Math.abs(proposal) * Math.min(1, mass[src]! / outgoing[src]!, room[dst]! / incoming[dst]!);
    const secondaryAllowed = dst < n || permeability[dst % n]! >= input.minSecondaryPermeability;
    const transfer = Math.min(
      scaled,
      remaining[src]!,
      room[dst]!,
      !secondaryAllowed && input.primaryAvailable ? input.primaryAvailable[src]! : Infinity
    );
    if (transfer <= liquid.minTransfer) return;
    if (viscosity && transfer <= Number.EPSILON * 8) return;
    if (input.primaryAvailable)
      input.primaryAvailable[src] = Math.max(0, input.primaryAvailable[src]! - transfer);
    remaining[src]! -= transfer;
    room[dst]! -= transfer;
    received[dst]! += transfer;
    if (input.captureTransfers)
      transfers.push({
        source: src % n,
        destination: dst % n,
        sourcePore: src >= n,
        destinationPore: dst >= n,
        secondaryAllowed,
        volume: transfer
      });
  };
  if (cacheEdges) {
    for (let i = 0; i < edgesA.length; i++) applyEdge(edgesA[i]!, edgesB[i]!, edgesValue[i]!);
  } else visitEdges(applyEdge);
  const nextFree = new Float64Array(n),
    nextPore = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const f = remaining[i]! + received[i]!,
      p = remaining[n + i]! + received[n + i]!;
    if (
      !Number.isFinite(f) ||
      !Number.isFinite(p) ||
      f < 0 ||
      p < 0 ||
      f > freeCapacity[i]! ||
      p > poreCapacity[i]!
    )
      throw new Error('Porous step exceeds capacity');
    nextFree[i] = f;
    nextPore[i] = p;
  }
  return { free: nextFree, pore: nextPore, workBytes: n * (viscosity ? 145 : 129), transfers };
}

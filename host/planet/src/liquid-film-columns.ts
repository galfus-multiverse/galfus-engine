import type { LiquidContact } from './liquid-support';
import type { VoxelCoord } from './types';

// Long columns stay in the bulk field. Limit the search for cells
// already represented by shallow terrain contacts.
const MAX_COLUMN_CELLS = 8;
const CORNER_REACH = 2;
// From a fringe cell, the search can reach a neighbouring column,
// scan its span, then look for contacts from any cell on that span.
export const FILM_COLUMN_REACH = 2 * MAX_COLUMN_CELLS + CORNER_REACH;

const axes = [0, 1, 2] as const;
const directions = [-1, 1] as const;
const faces = axes.flatMap((axis) => directions.map((direction) => ({ axis, direction })));
const offset = (p: VoxelCoord, axis: number, shift: number): VoxelCoord => [
  p[0] + (axis === 0 ? shift : 0),
  p[1] + (axis === 1 ? shift : 0),
  p[2] + (axis === 2 ? shift : 0)
];

export function createFilmColumns(
  threshold: number,
  amountAt: (position: VoxelCoord) => number,
  contactAt: (position: VoxelCoord) => LiquidContact | null,
  normalAt: (contact: LiquidContact) => VoxelCoord,
  isCovered: (position: VoxelCoord) => boolean
) {
  const owners = new Map<string, LiquidContact | null>();
  const columns = new Map<LiquidContact, number>();
  const fringe = new Map<string, boolean>();
  const owner = (position: VoxelCoord): LiquidContact | null => {
    const key = position.join(',');
    const cached = owners.get(key);
    if (cached !== undefined) return cached;
    let base = contactAt(position);
    if (!base && amountAt(position) >= threshold) {
      const active = [...faces];
      for (let distance = 1; distance < MAX_COLUMN_CELLS && active.length && !base; distance++) {
        for (let i = active.length - 1; i >= 0; i--) {
          const { axis, direction } = active[i]!;
          const candidate = offset(position, axis, distance * direction);
          if (amountAt(candidate) < threshold) {
            active.splice(i, 1);
            continue;
          }
          const contact = contactAt(candidate);
          if (!contact) continue;
          active.splice(i, 1);
          if (contact.axis === axis && contact.up === -direction && (!base || !contact.wall))
            base = contact;
        }
      }
    }
    owners.set(key, base);
    return base;
  };
  const columnLength = (contact: LiquidContact) => {
    const cached = columns.get(contact);
    if (cached !== undefined) return cached;
    const start: VoxelCoord = [contact.x, contact.y, contact.z];
    let steps = 1;
    for (; steps < MAX_COLUMN_CELLS; steps++) {
      const next = offset(start, contact.axis, steps * contact.up);
      if (owner(next) !== contact) break;
    }
    if (steps === MAX_COLUMN_CELLS) {
      const next = offset(start, contact.axis, steps * contact.up);
      if (amountAt(next) >= threshold && !contactAt(next)) steps = 0;
    }
    columns.set(contact, steps);
    return steps;
  };
  const coreOwner = (position: VoxelCoord): LiquidContact | null => {
    const base = owner(position);
    if (!base) return null;
    const start = base.axis === 0 ? base.x : base.axis === 1 ? base.y : base.z;
    return Math.abs(position[base.axis]! - start) < columnLength(base) ? base : null;
  };
  // Walk only through cells containing visible liquid. In particular a
  // diagonal touch or a gap through a solid corner does not create a path.
  const hasWetNeighbor = (origin: VoxelCoord, matches: (p: VoxelCoord) => boolean) => {
    const seen = new Set([origin.join(',')]);
    let front = [origin];
    for (let distance = 1; distance <= CORNER_REACH && front.length; distance++) {
      const next: VoxelCoord[] = [];
      for (const p of front)
        for (const { axis, direction } of faces) {
          const candidate = offset(p, axis, direction);
          const key = candidate.join(',');
          if (seen.has(key)) continue;
          seen.add(key);
          if (amountAt(candidate) < threshold) continue;
          if (matches(candidate)) return true;
          next.push(candidate);
        }
      front = next;
    }
    return false;
  };
  return (position: VoxelCoord) => {
    if (amountAt(position) < threshold) return false;
    if (coreOwner(position)) return true;
    const key = position.join(',');
    const cached = fringe.get(key);
    if (cached !== undefined) return cached;
    // A nearby contact can own cells on the other side of a bend. Do not
    // claim liquid running sideways off an exposed ledge.
    const straight = owner(position);
    const covered = isCovered(position);
    const attached =
      (!straight || columnLength(straight) > 0) &&
      hasWetNeighbor(position, (p) => {
        const contact = coreOwner(p);
        if (!contact) return false;
        if (covered) return true;
        const normal = normalAt(contact);
        return (
          (position[0] - contact.x) * normal[0] +
            (position[1] - contact.y) * normal[1] +
            (position[2] - contact.z) * normal[2] >=
          0.5
        );
      });
    fringe.set(key, attached);
    return attached;
  };
}

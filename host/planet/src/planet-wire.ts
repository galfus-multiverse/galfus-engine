import type { PlanetChunkBatch, PlanetChunkUpdate } from './chunk-stream';
import type { VoxelCoord } from './types';

export const PLANET_WIRE_VERSION = 1;
const MAX_FRAME_BYTES = 64 * 1024 ** 2;
type Descriptor = {
  kind: PlanetChunkUpdate['kind'];
  coord: VoxelCoord;
  revision: number;
  baseRevision?: number;
  bytes: number;
  indices: number;
};

/** A length-prefixed JSON header describes packed binary cell and index arrays. */
export function encodePlanetChunkBatch(batch: PlanetChunkBatch): Uint8Array<ArrayBuffer> {
  const descriptors: Descriptor[] = batch.updates.map((update) => ({
    kind: update.kind,
    coord: update.coord,
    revision: update.revision,
    baseRevision: update.kind === 'delta' ? update.baseRevision : undefined,
    bytes: update.kind === 'empty' ? 0 : update.cells.byteLength,
    indices: update.kind === 'delta' ? update.indices.length : 0
  }));
  const header = new TextEncoder().encode(
    JSON.stringify({ sequence: batch.sequence, tick: batch.tick, updates: descriptors })
  );
  const start = 4 + Math.ceil(header.length / 4) * 4;
  const length = start + descriptors.reduce((sum, d) => sum + d.bytes + 4 * d.indices, 0);
  if (length > MAX_FRAME_BYTES) throw new RangeError('Planet stream frame is too large');
  const payload = new Uint8Array(length);
  const view = new DataView(payload.buffer);
  view.setUint32(0, header.length, true);
  payload.set(header, 4);
  let offset = start;
  for (const update of batch.updates) {
    if (update.kind === 'empty') continue;
    if (update.kind === 'delta')
      for (const index of update.indices) {
        view.setUint32(offset, index, true);
        offset += 4;
      }
    payload.set(update.cells, offset);
    offset += update.cells.byteLength;
  }
  return payload;
}

export function decodePlanetChunkBatch(payload: ArrayBuffer): PlanetChunkBatch {
  if (payload.byteLength < 4 || payload.byteLength > MAX_FRAME_BYTES)
    throw new RangeError('Invalid Planet frame length');
  const view = new DataView(payload);
  const headerBytes = view.getUint32(0, true);
  let offset = 4 + Math.ceil(headerBytes / 4) * 4;
  if (offset > payload.byteLength) throw new RangeError('Invalid Planet frame header');
  const { tick, sequence, updates } = JSON.parse(
    new TextDecoder().decode(new Uint8Array(payload, 4, headerBytes))
  ) as {
    tick: number;
    sequence: number;
    updates: Descriptor[];
  };
  if (
    !Number.isSafeInteger(tick) ||
    tick < 0 ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1 ||
    !Array.isArray(updates) ||
    updates.length > 4096
  )
    throw new Error('Invalid Planet batch header');

  const decoded = updates.map((d): PlanetChunkUpdate => {
    if (
      !Number.isSafeInteger(d.bytes) ||
      d.bytes < 0 ||
      !Number.isSafeInteger(d.indices) ||
      d.indices < 0 ||
      offset + d.indices * 4 + d.bytes > payload.byteLength
    )
      throw new RangeError('Invalid Planet update length');
    const { coord, revision } = d;
    if (d.kind === 'empty' && !d.bytes && !d.indices) return { kind: 'empty', coord, revision };
    if (d.kind === 'snapshot' && !d.indices) {
      const cells = new Uint8Array(payload.slice(offset, offset + d.bytes));
      offset += d.bytes;
      return { kind: 'snapshot', coord, revision, cells };
    }
    if (d.kind !== 'delta' || !Number.isSafeInteger(d.baseRevision))
      throw new Error('Invalid Planet delta');
    const indices = new Uint32Array(d.indices);
    for (let i = 0; i < indices.length; i++, offset += 4) indices[i] = view.getUint32(offset, true);
    const cells = new Uint8Array(payload.slice(offset, offset + d.bytes));
    offset += d.bytes;
    return { kind: 'delta', coord, revision, baseRevision: d.baseRevision!, cells, indices };
  });
  if (offset !== payload.byteLength) throw new Error('Unexpected Planet frame data');
  return { tick, sequence, updates: decoded };
}

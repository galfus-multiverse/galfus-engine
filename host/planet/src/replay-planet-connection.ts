import {
  chunkKey,
  chunkTransfers,
  type PlanetChunkBatch,
  type PlanetChunkUpdate,
  type PlanetConnection,
  type PlanetWorldInfo
} from './chunk-stream';
import type { VoxelCoord } from './types';
import { PlanetChunkReplica } from './chunk-replica';

export function createReplayPlanetConnection(options: {
  world: PlanetWorldInfo;
  batches: readonly PlanetChunkBatch[];
}): PlanetConnection {
  return {
    async connect({ updatesPort, signal }) {
      signal.throwIfAborted();
      const replica = new PlanetChunkReplica(options.world);
      let remaining = 0,
        sequence = 0,
        awaiting = 0,
        tick = 0,
        closed = false;
      let interest = new Map<string, VoxelCoord>();
      const snapshots = new Set<string>();
      const publish = (updates: PlanetChunkUpdate[]) => {
        const batch = { tick, sequence: ++sequence, updates };
        awaiting = batch.sequence;
        updatesPort.postMessage(batch, chunkTransfers(batch));
      };
      const flush = () => {
        if (closed || awaiting || !interest.size) return;
        const initial: PlanetChunkUpdate[] = [];
        for (const key of snapshots) {
          const snapshot = replica.chunkSnapshot(interest.get(key)!);
          if (snapshot) {
            initial.push(snapshot);
            snapshots.delete(key);
          }
        }
        if (initial.length) return publish(initial);
        while (remaining < options.batches.length) {
          const batch = options.batches[remaining++]!;
          tick = batch.tick;
          const { missing } = replica.apply(batch);
          if (missing.length) throw new Error('Replay contains a delta without its base');
          const updates = batch.updates.flatMap((update) => {
            const key = chunkKey(update.coord);
            if (!interest.has(key)) return [];
            return snapshots.delete(key)
              ? [replica.chunkSnapshot(update.coord)!]
              : [structuredClone(update)];
          });
          if (updates.length) return publish(updates);
        }
      };
      const close = async () => {
        closed = true;
        updatesPort.close();
        signal.removeEventListener('abort', close);
      };
      signal.addEventListener('abort', close, { once: true });
      updatesPort.onmessage = ({ data }) => {
        if (awaiting && data.sequence === awaiting) {
          awaiting = 0;
          flush();
        }
      };
      return {
        world: options.world,
        setInterest(coords) {
          const next = new Map(coords.map((coord) => [chunkKey(coord), coord]));
          for (const key of snapshots) if (!next.has(key)) snapshots.delete(key);
          for (const key of next.keys()) if (!interest.has(key)) snapshots.add(key);
          interest = next;
          flush();
        },
        requestSnapshots(coords) {
          for (const coord of coords)
            if (interest.has(chunkKey(coord))) snapshots.add(chunkKey(coord));
          flush();
        },
        async request() {
          throw new Error('Planet replay is read-only');
        },
        close
      };
    }
  };
}

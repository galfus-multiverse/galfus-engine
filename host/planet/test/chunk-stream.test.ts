import { expect, test } from 'bun:test';
import {
  buildLiquidMesh,
  createLocalPlanetConnection,
  createPlanetAuthorityWorld,
  createPlanetSocketHandler,
  createRemotePlanetConnection,
  createReplayPlanetConnection,
  createWorkerPlanetAuthority,
  PlanetAuthority,
  type PlanetAuthorityConfig,
  type PlanetChunkBatch,
  type PlanetCommand,
  type PlanetConnection,
  type VoxelCoord
} from '../src';
import { PlanetChunkReplica } from '../src/chunk-replica';
import { decodePlanetChunkBatch, encodePlanetChunkBatch } from '../src/planet-wire';

const first: VoxelCoord = [0, 0, 0];
const shared: VoxelCoord = [1, 0, 0];
const far: VoxelCoord = [2, 0, 0];
const config: PlanetAuthorityConfig = {
  chunkSize: 4,
  maxChunks: 3,
  simulationRegions: [],
  bounds: { min: first, max: far },
  materials: [
    {
      id: 1,
      name: 'rock',
      density: 1,
      hardness: 1,
      porosity: 0,
      permeability: 0,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    }
  ],
  generator: { type: 'flat', materialId: 1, height: 1, compactionDepth: 1 },
  liquid: { stepSeconds: 0.1, gravity: { type: 'constant', vector: [0, -1, 0] } },
  scheduler: { maxPending: 1 }
};
const addWater: PlanetCommand = {
  kind: 'liquid',
  phase: 'primary',
  compartment: 'free',
  operation: 'add',
  position: [4, 1, 1],
  amount: 0.4
};

async function connect(connection: PlanetConnection) {
  const channel = new MessageChannel();
  const abort = new AbortController();
  let batch = Promise.withResolvers<PlanetChunkBatch>();
  channel.port2.onmessage = ({ data }) => batch.resolve(data);
  const session = await connection.connect({ updatesPort: channel.port1, signal: abort.signal });
  return {
    session,
    async read() {
      const next = await batch.promise;
      batch = Promise.withResolvers();
      channel.port2.postMessage({ sequence: next.sequence, generation: next.generation });
      return next;
    },
    async close() {
      abort.abort();
      channel.port2.close();
      await session.close();
    }
  };
}

test('the replica applies lossless deltas and rejects changes without a base', async () => {
  const world = createPlanetAuthorityWorld(config);
  const authority = new PlanetAuthority(world);
  const published: PlanetChunkBatch[] = [];
  const session = authority.open((batch) =>
    published.push(decodePlanetChunkBatch(encodePlanetChunkBatch(batch).buffer))
  );
  try {
    session.setInterest([first, shared]);
    session.acknowledge(1);
    await session.request(addWater);
    const [initial, delta] = published as [PlanetChunkBatch, PlanetChunkBatch];
    expect(initial.updates).toHaveLength(2);
    expect(delta.updates.map(({ kind, coord }) => ({ kind, coord }))).toEqual([
      { kind: 'delta', coord: shared }
    ]);
    const incomplete = new PlanetChunkReplica(authority.world);
    expect(incomplete.apply(delta).missing).toEqual([shared]);
    session.requestSnapshots([shared]);
    expect(published).toHaveLength(2);
    session.acknowledge(2);
    const repair = published[2]!;
    expect(repair.updates.map((update) => update.kind)).toEqual(['snapshot']);
    expect(incomplete.apply(repair).missing).toHaveLength(0);

    const replica = new PlanetChunkReplica(authority.world);
    replica.apply(initial);
    const old = replica.snapshot();
    replica.apply(delta);
    const next = replica.snapshot();
    expect(old.liquid(old.world(), 0).getCell([4, 1, 1]).amount).toBe(0);
    expect(next.liquid(next.world(), 0).getCell([4, 1, 1]).amount).toBe(0.4);
    for (const coord of [first, shared]) {
      // Cover the whole world needed by the current mesher, including halo.
      session.acknowledge(3);
      session.setInterest([first, shared, far]);
      if (published[3]) replica.apply(published[3]);
      const snapshot = replica.snapshot();
      const streamed = buildLiquidMesh(snapshot.liquid(snapshot.world(), 0), coord);
      const direct = buildLiquidMesh(world.primary, coord);
      expect(streamed.positions).toEqual(direct.positions);
      expect(streamed.indices).toEqual(direct.indices);
    }
  } finally {
    await session.close();
    authority.dispose();
  }
});

test('the same subscriber can consume a local worker and a deterministic replay', async () => {
  const local = await connect(createLocalPlanetConnection(config));
  try {
    local.session.setInterest([shared]);
    const initial = await local.read();
    await local.session.request(addWater);
    const change = await local.read();
    const replay = await connect(
      createReplayPlanetConnection({ world: local.session.world, batches: [initial, change] })
    );
    try {
      replay.session.setInterest([shared]);
      expect((await replay.read()).updates).toEqual(initial.updates);
      expect((await replay.read()).updates).toEqual(change.updates);
    } finally {
      await replay.close();
    }
  } finally {
    await local.close();
  }
});

test('sparse sampling keeps the full liquid mesh across seams and blend options', () => {
  const left: VoxelCoord = [-1, 0, 0];
  const world = createPlanetAuthorityWorld({ ...config, bounds: { min: left, max: shared } });
  const authority = new PlanetAuthority(world);
  const replica = new PlanetChunkReplica(authority.world);
  const session = authority.open((batch) => replica.apply(batch));
  try {
    for (const x of [-3, -1, 0, 1, 4]) {
      world.request({ ...addWater, position: [x, 1, 1], amount: x === 4 ? 0.015 : 0.6 });
      world.request({ ...addWater, position: [x, 2, 1], amount: x === 0 ? 0.65 : 0.18 });
    }
    session.setInterest([left, first, shared]);
    const snapshot = replica.snapshot();
    const source = snapshot.liquid(snapshot.world(), 0);
    const full = { ...source, scanFreeLiquid: undefined };
    for (const options of [
      { smoothing: 0, connectivity: 0, surfaceSupport: false },
      { smoothing: 0.5, connectivity: 0.4, flatShading: false },
      { smoothing: 0.8, surfaceThreshold: 0.38, solidMeshOptions: { smoothing: 0.5 } }
    ]) {
      expect(buildLiquidMesh(full, first, options).indices.length).toBeGreaterThan(0);
      for (const coord of [left, first, shared])
        expect(buildLiquidMesh(source, coord, options)).toEqual(
          buildLiquidMesh(full, coord, options)
        );
    }
  } finally {
    authority.dispose();
  }
});

test('remote subscribers receive overlapping revisions and resubscribe after a disconnect', async () => {
  const authority = await createWorkerPlanetAuthority(config);
  const sockets = new Set<Bun.ServerWebSocket<undefined>>();
  const handler = createPlanetSocketHandler<Bun.ServerWebSocket<undefined>>(authority, {
    worldId: 'test',
    authorize: (_socket, command) => command.kind === 'liquid'
  });
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, server) {
      return server.upgrade(req) ? undefined : new Response(null, { status: 426 });
    },
    websocket: {
      open(socket) {
        sockets.add(socket);
      },
      message: handler.message,
      close(socket) {
        sockets.delete(socket);
        handler.close(socket);
      }
    }
  });
  const connection = createRemotePlanetConnection({
    url: `ws://127.0.0.1:${server.port}`,
    worldId: 'test'
  });
  const clients: Awaited<ReturnType<typeof connect>>[] = [];
  try {
    const a = await connect(connection);
    clients.push(a);
    const b = await connect(connection);
    clients.push(b);
    a.session.setInterest([first, shared]);
    b.session.setInterest([shared, far]);
    expect((await a.read()).updates.map(({ coord }) => coord)).toEqual([first, shared]);
    expect((await b.read()).updates.map(({ coord }) => coord)).toEqual([shared, far]);
    await expect(a.session.request({ kind: 'pause', paused: true })).rejects.toThrow(
      'not authorized'
    );
    await a.session.request(addWater);
    const [afterA, afterB] = await Promise.all([a.read(), b.read()]);
    expect(afterA.updates).toEqual(afterB.updates);
    expect(afterA.updates).toHaveLength(1);
    expect(afterA.updates[0]?.coord).toEqual(shared);

    for (const socket of sockets) socket.close(1012, 'Restart test');
    const [recoveredA, recoveredB] = await Promise.all([a.read(), b.read()]);
    expect(recoveredA.generation).toBe(1);
    expect(recoveredB.generation).toBe(1);
    const refreshed = recoveredA.updates.find(({ coord }) => coord[0] === 1);
    expect(refreshed?.kind).toBe('snapshot');
    expect(refreshed).toEqual(recoveredB.updates.find(({ coord }) => coord[0] === 1));
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    server.stop(true);
    await authority.dispose();
  }
}, 15000);

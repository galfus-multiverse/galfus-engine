import { Realm3D } from '@galfus/engine';
import { createBunTransport } from '@galfus/transport-bun';
import {
  createFlatGenerator,
  LiquidRealmAdapter,
  LiquidSimulation,
  MaterialRegistry,
  VoxelWorld
} from '../../host/planet/src';

const transport = createBunTransport({ headless: true }),
  realm = new Realm3D(987);
realm.bindEngine(transport.engine);
const materials = new MaterialRegistry([
  {
    id: 1,
    name: 'soil',
    density: 1,
    hardness: 1,
    porosity: 0.5,
    permeability: 0.5,
    compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
  }
]);
const world = new VoxelWorld({
  materials,
  generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 4 }),
  chunkSize: 16,
  maxChunks: 1
});
const liquid = new LiquidSimulation(world, {
  stepSeconds: 0.05,
  gravity: { type: 'constant', vector: [0, -1, 0] }
});
const results: Record<string, unknown> = {};
try {
  for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) liquid.addLiquid([x, 0, z], 0.5);
  for (const flowMode of ['cell', 'chunk'] as const) {
    const adapter = new LiquidRealmAdapter(liquid, realm, { color: [0.1, 0.4, 0.7, 1], flowMode });
    try {
      adapter.addRegion([0, 0, 0]);
      adapter.sync(0);
      const meshing: number[] = [],
        upload: number[] = [];
      let bytes = 0;
      for (let i = 0; i < 25; i++) {
        if (i % 2 === 0) liquid.addLiquid([5, 0, 5], 0.01);
        else liquid.removeLiquid([5, 0, 5], 0.01);
        adapter.sync((i + 1) / 20);
        const stats = adapter.stats();
        if (i >= 5) {
          meshing.push(stats.lastMeshMs);
          upload.push(stats.lastUploadMs);
        }
        bytes = stats.lastUploadBytes;
      }
      meshing.sort((a, b) => a - b);
      upload.sort((a, b) => a - b);
      results[flowMode] = {
        samples: 20,
        meshingP50Ms: meshing[10],
        meshingP95Ms: meshing[19],
        uploadP50Ms: upload[10],
        uploadP95Ms: upload[19],
        bytesPerUpdate: bytes
      };
    } finally {
      adapter.dispose();
    }
  }
  console.log(
    JSON.stringify(
      {
        results,
        scope:
          'one 16³ liquid region, debug native library, CPU submission; no simulation step or GPU completion'
      },
      null,
      2
    )
  );
} finally {
  liquid.dispose({ discard: true });
  world.dispose();
  realm.dispose();
  transport.dispose();
}

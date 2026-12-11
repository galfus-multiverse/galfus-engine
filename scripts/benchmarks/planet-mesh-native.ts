import { Realm3D } from '@galfus/engine';
import { createBunTransport } from '@galfus/transport-bun';
import {
  createFlatGenerator,
  MaterialRegistry,
  PlanetRealmAdapter,
  VoxelWorld
} from '../../host/planet/src';

const transport = createBunTransport({ headless: true });
const realm = new Realm3D(984);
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
  generator: createFlatGenerator({ materialId: 1, height: 0, compactionDepth: 16 }),
  chunkSize: 16,
  maxChunks: 4
});
const adapter = new PlanetRealmAdapter(
  world,
  realm,
  realm.createMaterial({ baseColor: [1, 1, 1, 1] }).materialId
);
try {
  adapter.addRegion([0, -1, 0]);
  adapter.sync();
  const samples: number[] = [];
  for (let i = 0; i < 25; i++) {
    if (i % 2 === 0) world.removeSolid([5, -1, 5], 1);
    else world.addSolid([5, -1, 5], 1, 1);
    const start = performance.now();
    adapter.sync();
    if (i >= 5) samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  console.log(
    JSON.stringify(
      {
        samples: samples.length,
        p50Ms: samples[10],
        p95Ms: samples[19],
        scope:
          'one 16^3 region, mesh build + SDK packing + flush and TriMesh rebuild; CPU, debug native library, no GPU completion'
      },
      null,
      2
    )
  );
} finally {
  adapter.dispose();
  world.dispose();
  realm.dispose();
  transport.dispose();
}

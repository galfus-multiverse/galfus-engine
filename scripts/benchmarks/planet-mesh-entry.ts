import {
  buildPlanetMesh,
  createFlatGenerator,
  MaterialRegistry,
  VoxelWorld
} from '../../host/planet/src';

function runPlanetMeshBenchmark() {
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
    maxChunks: 16
  });
  world.getChunk([0, -1, 0]);
  const timings: number[] = [];
  let vertices = 0,
    triangles = 0,
    bytes = 0;
  for (let i = 0; i < 25; i++) {
    const start = performance.now();
    const mesh = buildPlanetMesh(world, [0, -1, 0]);
    const elapsed = performance.now() - start;
    if (i >= 5) timings.push(elapsed);
    vertices = mesh.positions.length / 3;
    triangles = mesh.indices.length / 3;
    bytes =
      mesh.positions.byteLength +
      mesh.normals.byteLength +
      mesh.colors.byteLength +
      mesh.indices.byteLength;
  }
  timings.sort((a, b) => a - b);
  world.dispose();
  return {
    size: 16,
    triangles,
    vertices,
    semanticBytes: bytes,
    canonicalVertexAndIndexBytes: vertices * 136 + triangles * 3 * 4,
    p50Ms: timings[10],
    p95Ms: timings[19]
  };
}
Object.assign(globalThis, { runPlanetMeshBenchmark });

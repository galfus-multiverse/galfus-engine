import { createFlatGenerator, MaterialRegistry, VoxelWorld } from '../../host/planet/src';

function runVoxelPhase1() {
  const materials = new MaterialRegistry([
    {
      id: 1,
      name: 'soil',
      density: 1,
      hardness: 1,
      porosity: 0.4,
      permeability: 0.5,
      compaction: { density: 1.2, hardness: 1.5, porosity: 0.5, permeability: 0.25 }
    }
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: 0, compactionDepth: 32 }),
    maxChunks: 256
  });
  const start = performance.now();
  for (let i = 0; i < 256; i++) world.getChunk([(i % 16) - 8, -1, Math.floor(i / 16) - 8]);
  const generationMs = performance.now() - start;
  const editStart = performance.now();
  for (let i = 0; i < 1000; i++) {
    const x = (i % 128) - 64;
    const z = Math.floor(i / 128) - 4;
    world.removeSolid([x, -1, z], 1);
  }
  const editsMs = performance.now() - editStart;
  if (world.getCell([-1, -1, -1]).occupancy !== 254 || world.revision !== 1000)
    throw new Error('Browser world verification failed');
  const result = {
    chunks: world.residentChunks,
    cells: world.residentChunks * 16 ** 3,
    residentBytes: world.residentBytes,
    generationMs,
    edits: 1000,
    editsMs
  };
  world.dispose();
  return result;
}

Object.assign(globalThis, { runVoxelPhase1 });

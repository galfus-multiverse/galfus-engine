import {
  buildPlanetMesh,
  createFlatGenerator,
  MaterialRegistry,
  VoxelWorld
} from '../../host/planet/src';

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
  generator: createFlatGenerator({ materialId: 1, height: 0, compactionDepth: 10 }),
  chunkSize: 4,
  maxChunks: 1
});
const mesh = buildPlanetMesh(world, [0, -1, 0]);
const vertices = [];
for (let i = 0; i < mesh.positions.length; i += 3) {
  vertices.push({
    position: [mesh.positions[i]! - 2.5, mesh.positions[i + 2]! - 2.5, mesh.positions[i + 1]! - 4],
    normal: [mesh.normals[i]!, mesh.normals[i + 2]!, mesh.normals[i + 1]!],
    color: [1, 0, 0, 1]
  });
}
await Bun.write(
  '.tmp/planet-render-geometry.json',
  JSON.stringify({ vertices, indices: Array.from(mesh.indices) })
);
world.dispose();

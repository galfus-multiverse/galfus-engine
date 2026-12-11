import { expect, test } from 'bun:test';
import {
  createFlatGenerator,
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  SedimentSimulation,
  type VoxelCoord,
  VoxelWorld
} from '../src';
import { occupiedComponentIndices, SedimentStore } from '../src/sediment-store';

test('sparse activity crosses chunk boundaries and responds to edits near existing liquid', () => {
  const materials = new MaterialRegistry([
    {
      id: 1,
      name: 'soil',
      density: 1,
      hardness: 1,
      porosity: 0.5,
      permeability: 1,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    },
    {
      id: 2,
      name: 'sealed',
      density: 1,
      hardness: 1,
      porosity: 0,
      permeability: 0,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    }
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 1 }),
    chunkSize: 8,
    maxChunks: 2
  });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.1,
    mobility: 10,
    gravity: { type: 'constant', vector: [1, 0, 0] }
  });
  const scheduler = new PlanetScheduler(world, { maxPending: 2 });
  const regions: VoxelCoord[] = [
    [0, 0, 0],
    [1, 0, 0]
  ];
  try {
    for (const region of regions) scheduler.setMode(region, 'active');
    world.addSolid([8, 3, 3], 2, 255);
    world.addSolid([9, 3, 3], 1, 255);
    liquid.addLiquid([7, 3, 3], 0.8);
    const step = () => {
      scheduler.advanceTick();
      scheduler.enqueue(regions);
      expect(liquid.step(scheduler, scheduler.claim()!)).toBe(true);
    };
    step();
    expect(liquid.getCell([8, 3, 3]).amount).toBe(0);
    expect(liquid.stats().candidateCells).toBeLessThan(100);
    expect(liquid.stats().activeCells).toBe(1024);
    world.removeSolid([8, 3, 3], 255);
    step();
    expect(liquid.getCell([8, 3, 3]).amount).toBeGreaterThan(0);
    expect(liquid.getPoreCell([9, 3, 3]).amount).toBeGreaterThan(0);
    expect(liquid.stats().totalLiquid).toBeCloseTo(0.8, 12);
  } finally {
    liquid.dispose({ discard: true });
    scheduler.dispose();
    world.dispose();
  }
});

test('player-created granular solids enter the active set after earlier steps', () => {
  const materials = new MaterialRegistry([
    {
      id: 1,
      name: 'sand',
      density: 1,
      hardness: 1,
      porosity: 0,
      permeability: 0,
      granular: { rate: 2550 },
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    }
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 1 }),
    chunkSize: 4,
    maxChunks: 1
  });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.1,
    gravity: { type: 'constant', vector: [0, -1, 0] }
  });
  const sediment = new SedimentSimulation(liquid);
  const scheduler = new PlanetScheduler(world, { maxPending: 1 });
  const region: VoxelCoord = [0, 0, 0];
  try {
    scheduler.setMode(region, 'active');
    const step = () => {
      scheduler.advanceTick();
      scheduler.enqueue([region]);
      expect(sediment.step(scheduler, scheduler.claim()!)).toBe(true);
    };
    step();
    world.addSolid([1, 2, 1], 1, 255);
    step();
    expect(world.getCell([1, 2, 1]).occupancy).toBe(0);
    expect(world.getCell([1, 1, 1]).occupancy).toBe(255);
  } finally {
    sediment.dispose({ discard: true });
    liquid.dispose({ discard: true });
    scheduler.dispose();
    world.dispose();
  }
});

test('component activity tracks multiple materials and transaction rollback', () => {
  const materials = new MaterialRegistry([
    {
      id: 1,
      name: 'rock',
      density: 1,
      hardness: 1,
      porosity: 0,
      permeability: 0,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    }
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 1 }),
    chunkSize: 2,
    maxChunks: 1
  });
  const store = new SedimentStore(world, 2, 10),
    region: VoxelCoord = [0, 0, 0];
  try {
    const add = store.begin();
    add.add(region, 3, 1, 0.2);
    add.add(region, 3, 2, 0.3);
    add.add(region, 7, 1, 0.4);
    add.commit();
    const staged = store.begin();
    staged.remove(region, 3, 1, 0.2);
    expect(occupiedComponentIndices(staged, [region], 8)).toEqual([3, 7]);
    staged.remove(region, 3, 2, 0.3);
    expect(occupiedComponentIndices(staged, [region], 8)).toEqual([7]);
    staged.rollback();
    const read = store.begin();
    expect(occupiedComponentIndices(read, [region], 8)).toEqual([3, 7]);
    expect(read.get(region, 3, 1)).toBeCloseTo(0.2);
    expect(read.get(region, 3, 2)).toBeCloseTo(0.3);
    read.remove(region, 3, 1, 0.2);
    read.remove(region, 3, 2, 0.3);
    read.remove(region, 7, 1, 0.4);
    read.commit();
    expect(store.find(region)).toBeUndefined();
  } finally {
    store.dispose();
    world.dispose();
  }
});

test('sparse and dense traversal commit identical fluid and pore inventories across edits', () => {
  const create = () => {
    const materials = new MaterialRegistry([
      {
        id: 1,
        name: 'soil',
        density: 1,
        hardness: 1,
        porosity: 0.5,
        permeability: 1,
        compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
      }
    ]);
    const world = new VoxelWorld({
      materials,
      generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 1 }),
      chunkSize: 8,
      maxChunks: 2
    });
    const liquid = new LiquidSimulation(world, {
      stepSeconds: 0.1,
      mobility: 3,
      gravity: { type: 'constant', vector: [1, -0.5, 0] }
    });
    const scheduler = new PlanetScheduler(world, { maxPending: 1 });
    const regions: VoxelCoord[] = [
      [0, 0, 0],
      [1, 0, 0]
    ];
    for (const region of regions) scheduler.setMode(region, 'active');
    world.addSolid([8, 3, 3], 1, 128);
    world.addSolid([9, 3, 3], 1, 255);
    liquid.addLiquid([7, 3, 3], 0.8);
    liquid.addPoreLiquid([9, 3, 3], 0.15);
    return { world, liquid, scheduler, regions };
  };
  const sparse = create(),
    dense = create();
  try {
    for (let tick = 0; tick < 30; tick++) {
      if (tick === 8) for (const scene of [sparse, dense]) scene.world.addSolid([8, 4, 3], 1, 64);
      if (tick === 15) for (const scene of [sparse, dense]) scene.world.removeSolid([8, 4, 3], 64);
      // Force the dense fallback without adding matter; the face mask still checks actual values.
      const chunks = (dense.liquid as unknown as { chunks: Map<string, { active: Set<number> }> })
        .chunks;
      for (let index = 0; index < 80; index++) chunks.get('0,0,0')!.active.add(index);
      for (const scene of [sparse, dense]) {
        scene.scheduler.advanceTick();
        scene.scheduler.enqueue(scene.regions);
        expect(scene.liquid.step(scene.scheduler, scene.scheduler.claim()!)).toBe(true);
      }
      for (const region of sparse.regions) {
        const a = sparse.liquid.snapshotAmounts(region),
          b = dense.liquid.snapshotAmounts(region);
        expect(a.free).toEqual(b.free);
        expect(a.pore).toEqual(b.pore);
      }
    }
  } finally {
    for (const scene of [sparse, dense]) {
      scene.liquid.dispose({ discard: true });
      scene.scheduler.dispose();
      scene.world.dispose();
    }
  }
});

test('player-created granular material moves across chunks and reacts to a newly opened path', () => {
  const materials = new MaterialRegistry([
    {
      id: 1,
      name: 'sand',
      density: 1,
      hardness: 1,
      porosity: 0,
      permeability: 0,
      granular: { rate: 2550 },
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    },
    {
      id: 2,
      name: 'rock',
      density: 1,
      hardness: 1,
      porosity: 0,
      permeability: 0,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    }
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 1 }),
    chunkSize: 4,
    maxChunks: 2
  });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.1,
    gravity: { type: 'constant', vector: [1, 0, 0] }
  });
  const sediment = new SedimentSimulation(liquid);
  const scheduler = new PlanetScheduler(world, { maxPending: 1 });
  const regions: VoxelCoord[] = [
    [0, 0, 0],
    [1, 0, 0]
  ];
  try {
    for (const region of regions) scheduler.setMode(region, 'active');
    const step = () => {
      scheduler.advanceTick();
      scheduler.enqueue(regions);
      expect(sediment.step(scheduler, scheduler.claim()!)).toBe(true);
    };
    step();
    world.addSolid([3, 1, 1], 1, 255);
    world.addSolid([4, 1, 1], 2, 255);
    step();
    expect(world.getCell([3, 1, 1]).occupancy).toBe(255);
    world.removeSolid([4, 1, 1], 255);
    step();
    expect(world.getCell([3, 1, 1]).occupancy).toBe(0);
    expect(world.getCell([4, 1, 1]).occupancy).toBe(255);
    step();
    expect(world.getCell([4, 1, 1]).occupancy).toBe(0);
    expect(world.getCell([5, 1, 1]).occupancy).toBe(255);
  } finally {
    sediment.dispose({ discard: true });
    liquid.dispose({ discard: true });
    scheduler.dispose();
    world.dispose();
  }
});

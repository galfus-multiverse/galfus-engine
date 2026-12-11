import { expect, test } from 'bun:test';
import { Realm3D } from '@galfus/engine';
import { createBunTransport } from '@galfus/transport-bun';
import {
  createSphereGenerator,
  ImmiscibleSimulation,
  LiquidSimulation,
  MaterialRegistry,
  PlanetRealmAdapter,
  PlanetScheduler,
  SedimentSimulation,
  SoluteSimulation,
  VoxelWorld
} from '../src';
import type { VoxelCoord } from '../src';

test('radial mixed world preserves material through edits, paused regions and coupled simulations', () => {
  const material = {
    density: 1,
    hardness: 1,
    porosity: 0.5,
    permeability: 1,
    compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
  };
  const materials = new MaterialRegistry([
    { id: 1, name: 'soil', ...material, erosion: { threshold: 0, rate: 2550, settlingRate: 0 } },
    { id: 2, name: 'sand', ...material, erosion: { threshold: 10, rate: 0, settlingRate: 255 } },
    {
      id: 3,
      name: 'rock',
      ...material,
      porosity: 0,
      permeability: 0,
      erosion: { threshold: 0, rate: 100, settlingRate: 0 }
    }
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createSphereGenerator({
      materialId: 1,
      center: [0.5, 0.5, 0.5],
      radius: 1.5,
      compactionDepth: 4
    }),
    chunkSize: 1,
    maxChunks: 8
  });
  const regions: VoxelCoord[] = [
    [0, 0, 0],
    [1, 0, 0],
    [2, 0, 0],
    [3, 0, 0],
    [2, 1, 0]
  ];
  const scheduler = new PlanetScheduler(world, { maxPending: 4 });
  regions.forEach((p) => scheduler.setMode(p, 'active'));
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.1,
    mobility: 10,
    gravity: { type: 'radial', center: [0.5, 0.5, 0.5], strength: 1 }
  });
  const phase = new ImmiscibleSimulation(liquid, {
    primaryDensity: 1,
    secondaryDensity: 0.5,
    secondaryViscosity: 1,
    separationRate: 1
  });
  const sediment = new SedimentSimulation(liquid);
  const solute = new SoluteSimulation(liquid, {
    rules: [{ materialId: 1, solubility: 1, dissolveRate: 255, precipitateRate: 0 }]
  });
  const edge = regions[1]!,
    middle = regions[2]!,
    outer = regions[3]!;
  world.removeSolid(edge, 55); // An edit on a shared chunk boundary.
  world.addSolid(regions[4]!, 3, 255);
  liquid.addLiquid(middle, 0.65);
  phase.add(middle, 0.1);
  liquid.addLiquid(outer, 0.4);
  sediment.add(outer, 2, 0.1);
  const solidMass = (id: number) =>
    regions.reduce((sum, p) => {
      const cell = world.getCell(p);
      return sum + (cell.materialId === id ? cell.occupancy / 255 : 0);
    }, 0);
  const initialSoil = solidMass(1),
    initialSand = solidMass(2) + (sediment.totals().get(2) ?? 0),
    initialRock = solidMass(3);
  const step = (
    simulation: LiquidSimulation | ImmiscibleSimulation | SedimentSimulation | SoluteSimulation
  ) => {
    scheduler.advanceTick();
    scheduler.enqueue(regions);
    const lease = scheduler.claim();
    if (!lease || !simulation.step(scheduler, lease)) throw new Error('Job did not commit');
  };
  scheduler.setMode(outer, 'paused');
  scheduler.enqueue(regions);
  expect(scheduler.claim()).toBeUndefined();
  scheduler.setMode(outer, 'active');
  const stale = scheduler.claim()!;
  world.removeSolid(edge, 1);
  expect(liquid.step(scheduler, stale)).toBe(false);
  expect(solute.step(scheduler, scheduler.claim()!)).toBe(true);
  expect(solute.totals().get(1) ?? 0).toBeGreaterThan(0);
  step(liquid);
  expect(liquid.getPoreCell(edge).amount).toBeGreaterThan(0);
  expect(phase.getCell(middle).secondary).toBeLessThan(0.1);
  expect(phase.getCell(edge, 'pore').secondary).toBeGreaterThan(0);
  step(sediment);
  expect(sediment.totals().get(3) ?? 0).toBeGreaterThan(0);
  expect(solidMass(2)).toBeGreaterThan(0);
  step(phase);
  expect(phase.totals().free + phase.totals().pore).toBeCloseTo(0.1, 10);
  expect(
    solidMass(1) + (sediment.totals().get(1) ?? 0) + (solute.totals().get(1) ?? 0)
  ).toBeCloseTo(initialSoil - 1 / 255, 10);
  expect(solidMass(2) + (sediment.totals().get(2) ?? 0)).toBeCloseTo(initialSand, 10);
  expect(solidMass(3) + (sediment.totals().get(3) ?? 0)).toBeCloseTo(initialRock, 10);
  if (process.env.GALFUS_TEST_NATIVE_PHYSICS === '1') {
    const transport = createBunTransport({ headless: true });
    const realm = new Realm3D(986);
    realm.bindEngine(transport.engine);
    const materialId = realm.createMaterial({ baseColor: [1, 1, 1, 1] }).materialId;
    const adapter = new PlanetRealmAdapter(world, realm, materialId);
    try {
      const rock = regions[4]!;
      adapter.addRegion(rock);
      adapter.sync();
      expect(adapter.getRegion(rock)?.geometryId).toBeDefined();
      expect(adapter.getRegion(rock)?.collider).toBeDefined();
      const before = realm.raycast([2.5, 4, 0.5], [0, -1, 0], 8)[0];
      expect(before).toBeDefined();
      world.removeSolid(rock, 100);
      const originalFlush = realm.flush.bind(realm);
      realm.flush = () => {
        originalFlush();
        throw new Error('injected integrated failure');
      };
      expect(() => adapter.sync()).toThrow('injected integrated failure');
      expect(adapter.pendingCount).toBe(1);
      realm.flush = originalFlush;
      adapter.sync();
      expect(adapter.pendingCount).toBe(0);
      expect(adapter.getRegion(rock)?.publishedRevision).toBe(world.revision);
      const after = realm.raycast([2.5, 4, 0.5], [0, -1, 0], 8)[0];
      expect(after?.distance ?? Infinity).toBeGreaterThan(before!.distance);
    } finally {
      adapter.dispose();
      realm.dispose();
      transport.dispose();
    }
  }
});

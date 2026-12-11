import { expect, test } from 'bun:test';
import { createFlatGenerator, MaterialRegistry, VoxelWorld } from '../src';
import { DISPERSED, prepareImmiscibleTransport, SECONDARY } from '../src/immiscible-transport';
import { SedimentStore } from '../src/sediment-store';
import type { VoxelCoord } from '../src';

function fixture() {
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
    chunkSize: 1,
    maxChunks: 2
  });
  const free = new SedimentStore(world, 2, 1),
    pore = new SedimentStore(world, 2, 1);
  const regions: VoxelCoord[] = [
    [0, 0, 0],
    [1, 0, 0]
  ];
  const f = free.begin(),
    p = pore.begin();
  f.add(regions[0]!, 0, SECONDARY, 0.4);
  f.add(regions[1]!, 0, SECONDARY, 0.1);
  f.add(regions[0]!, 0, DISPERSED, 0.1);
  p.add(regions[1]!, 0, SECONDARY, 0.02);
  f.commit();
  p.commit();
  return { world, free, pore, regions };
}
const initial = new Float64Array([0.8, 0.2]);
const bulk = [{ source: 0, destination: 1, volume: 0.1 }];
const prePore = new Float64Array([0.7, 0.3]),
  originalPore = new Float64Array([0, 0.1]);
const exchange = {
  initialFree: prePore,
  initialPore: originalPore,
  transfers: [{ source: 0, destination: 1, volume: 0.05, sourcePore: false, destinationPore: true }]
};
const finalFree = new Float64Array([0.65, 0.3]),
  finalPore = new Float64Array([0, 0.15]);

test('resuming a staged phase transfer matches a single preparation and rollback remains atomic', () => {
  const one = fixture(),
    two = fixture(),
    rejected = fixture();
  const direct = prepareImmiscibleTransport(
    one.free,
    one.pore,
    one.regions,
    initial,
    bulk,
    finalFree,
    exchange,
    finalPore,
    1,
    2
  );
  const draft = prepareImmiscibleTransport(
    two.free,
    two.pore,
    two.regions,
    initial,
    bulk,
    prePore,
    undefined,
    originalPore,
    1,
    2
  );
  draft.resume(exchange, finalFree, finalPore);
  expect(draft.primaryTransfers).toEqual(direct.primaryTransfers);
  expect(draft.secondaryTransfers).toEqual(direct.secondaryTransfers);
  expect(draft.primaryPorous).toEqual(direct.primaryPorous);
  expect(draft.secondaryPorous).toEqual(direct.secondaryPorous);
  direct.commit();
  draft.commit();
  for (const region of one.regions) {
    expect(two.free.find(region)).toEqual(one.free.find(region));
    expect(two.pore.find(region)).toEqual(one.pore.find(region));
  }
  const before = rejected.free.totals();
  const failing = prepareImmiscibleTransport(
    rejected.free,
    rejected.pore,
    rejected.regions,
    initial,
    bulk,
    prePore,
    undefined,
    originalPore,
    1,
    2
  );
  expect(() => failing.resume(exchange, new Float64Array([0, 0]), finalPore)).toThrow(
    'Invalid phase composition'
  );
  failing.rollback();
  expect(rejected.free.totals()).toEqual(before);
  expect(rejected.pore.totals().get(SECONDARY)).toBe(0.02);
});

test('component storage keeps distinct keys when a caller reuses a mutable coordinate', () => {
  const { free } = fixture();
  const coord: [number, number, number] = [0, 0, 0];
  const transaction = free.begin();
  transaction.add(coord, 0, SECONDARY, 0.05);
  coord[0] = 1;
  transaction.add(coord, 0, SECONDARY, 0.03);
  transaction.commit();
  expect(free.find([0, 0, 0])?.get(SECONDARY)?.[0]).toBeCloseTo(0.45, 14);
  expect(free.find([1, 0, 0])?.get(SECONDARY)?.[0]).toBeCloseTo(0.13, 14);
});

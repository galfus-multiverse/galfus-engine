import { createRuntime } from '@galfus/engine';
import { LiquidRealmAdapter, PlanetRealmAdapter } from '@galfus/planet';
import { createBunTransport } from '@galfus/transport-bun';
import { ASTEROID_REGIONS, createAsteroidWorld } from '../../host/demos/src/planet/asteroid-world';
import { asteroidColor, facetedAsteroidMesh } from '../../host/demos/src/planet/asteroid-visuals';

// Headless CPU workload: 10 Hz simulation and six 60 Hz publication calls per step.
const runtime = createRuntime(createBunTransport({ headless: true }));
const realm = runtime.createRealm3D();
const scene = createAsteroidWorld();
const material = realm.createMaterial({
  baseColor: [1, 1, 1, 0.24],
  surfaceType: 'transparent',
  side: 'double',
  roughness: 0.9
}).materialId;
const terrain = new PlanetRealmAdapter(
  scene.world,
  realm,
  material,
  asteroidColor,
  [0, 0, 0],
  facetedAsteroidMesh,
  { smoothing: 1, connectivity: 0.85 }
);
const water = new LiquidRealmAdapter(scene.liquid, realm, {
  color: [0.04, 0.35, 0.9, 1],
  surfaceThreshold: 0.012,
  smoothing: 1,
  connectivity: 0.85,
  flatShading: true,
  frequency: 1.4,
  contrast: 0,
  minIntervalSeconds: 0.2
});
try {
  for (const region of ASTEROID_REGIONS) {
    terrain.addRegion(region);
    water.addRegion(region);
  }
  terrain.sync();
  water.sync(0);
  for (let i = 0; i < 4; i++) scene.addWater();
  const initialMass = scene.liquid.stats().totalLiquid;
  const simulation: number[] = [],
    publication: number[] = [];
  for (let tick = 0; tick < 60; tick++) {
    let start = performance.now();
    scene.step();
    simulation.push(performance.now() - start);
    for (let frame = 1; frame <= 6; frame++) {
      start = performance.now();
      water.sync((tick * 6 + frame) / 60, 1);
      publication.push(performance.now() - start);
    }
  }
  const finalMass = scene.liquid.stats().totalLiquid;
  if (Math.abs(finalMass - initialMass) > 1e-9) throw new Error('Liquid mass changed');
  const summary = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    return {
      p50: sorted[Math.floor(sorted.length * 0.5)],
      p95: sorted[Math.floor(sorted.length * 0.95)],
      max: sorted[sorted.length - 1]
    };
  };
  console.log(
    JSON.stringify(
      {
        simulationMs: summary(simulation),
        publicationMs: summary(publication),
        liquidMass: finalMass,
        rendering: water.stats(6)
      },
      null,
      2
    )
  );
} finally {
  water.dispose();
  terrain.dispose();
  scene.dispose();
  runtime.dispose();
}

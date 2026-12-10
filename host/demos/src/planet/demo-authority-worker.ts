import { type PlanetAuthorityWorld, servePlanetAuthorityWorker } from '@galfus/planet';
import { ASTEROID_REGIONS, createAsteroidWorld } from './asteroid-world';
import { AQUARIUM_REGIONS, createAquariumWorld } from './aquarium-world';
import { createLakeWorld, LAKE_REGIONS } from './lake-world';

type Demo = 'plnt1' | 'plnt2' | 'plnt3';

servePlanetAuthorityWorker<Demo>(globalThis as unknown as Worker, (demo): PlanetAuthorityWorld => {
  const aquarium = demo === 'plnt2' ? createAquariumWorld() : undefined;
  const scene = demo === 'plnt1' ? createAsteroidWorld() : (aquarium ?? createLakeWorld());
  const regions =
    demo === 'plnt1' ? ASTEROID_REGIONS : demo === 'plnt2' ? AQUARIUM_REGIONS : LAKE_REGIONS;
  const axes = [0, 1, 2] as const;
  const x = (axis: number) => regions.map((coord) => coord[axis]!);
  if (demo === 'plnt3') for (let i = 0; i < 32; i++) scene.step();
  return {
    world: scene.world,
    primary: scene.liquid,
    bounds: {
      min: [Math.min(...x(axes[0])), Math.min(...x(axes[1])), Math.min(...x(axes[2]))],
      max: [Math.max(...x(axes[0])), Math.max(...x(axes[1])), Math.max(...x(axes[2]))]
    },
    stepSeconds: scene.liquid.stepSeconds,
    step() {
      aquarium?.feedInlet();
      scene.step();
    },
    request(command) {
      if (command.kind !== 'action') throw new Error('Unsupported demo command');
      if (command.name === 'addWater') return scene.addWater();
      if (aquarium && (command.name === 'toggleInlet' || command.name === 'toggleDrain'))
        return Number(aquarium[command.name]());
      if (
        command.name === 'excavate' &&
        'excavate' in scene &&
        typeof scene.excavate === 'function'
      )
        return scene.excavate();
      throw new Error('Unknown demo action');
    },
    dispose: scene.dispose
  };
});

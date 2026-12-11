/** Interactive demonstration of editable 3D meshes and synchronized TriMesh collision. */
import { attachPhysics3D, isKey, type Model3DComponent, utils3D } from '@galfus/engine';
import { runDemoLoop } from '../common/loop';
import { createDemoSession, type HostDemoOptions } from '../common/options';
import { createEditableMeshScene } from './editable-mesh-scene';
import { createEditableMeshHud } from './editable-mesh-hud';

export async function runDemo3d16(options: HostDemoOptions = {}): Promise<void> {
  const { runtime, targetId, windowId, maxFrames, headless, size } = createDemoSession(
    'Galfus 3D-16 | 1: dig  2: raise  R: reset  U: unload/reload  B: reset balls  O: orbit',
    options
  );
  try {
    const realm = runtime.createRealm3D();
    const physics = await attachPhysics3D(runtime, realm, { gravity: [0, -9.81, 0] });
    const cameraPosition: [number, number, number] = [10, 9, 14];
    const camera = realm.createCamera(
      { fovY: 50, near: 0.1, far: 100, cameraSlot: 1 },
      { position: cameraPosition }
    );
    realm.setCameraLookAt(camera, { target: [0, -0.5, 0], up: [0, 1, 0] });
    realm.setEnvironment({
      ambientColor: [0.24, 0.26, 0.31, 1],
      exposure: 1.1,
      skybox: {
        mode: 'procedural',
        skyColor: [0.16, 0.32, 0.55, 1],
        horizonColor: [0.6, 0.7, 0.78, 1],
        groundColor: [0.08, 0.1, 0.12, 1],
        sunDirection: [0.4, 0.8, 0.3, 0],
        sunColor: [1, 0.94, 0.8, 2],
        intensity: 1
      }
    });
    const sun: [number, number, number] = [8, 14, 8];
    realm.createLight(
      { kind: 'directional', color: [1, 0.95, 0.85], intensity: 2.3, castShadow: true },
      { position: sun, rotation: utils3D.quatFromLookAt(sun, [0, 0, 0]) }
    );
    const scene = createEditableMeshScene(realm, physics);
    const ballMaterial = realm.createMaterial({
      baseColor: [1, 0.45, 0.08, 1],
      metallic: 0.25,
      roughness: 0.3
    }).materialId;
    const ballPositions: [number, number, number][] = [
      [-1.5, 4, 0],
      [1.4, 5.5, 0.3],
      [0, 7, -0.8]
    ];
    const balls = ballPositions.map((position) => {
      const ball = realm.createSphere(0.42, 16, 24, ballMaterial, { position }).entityId;
      realm.addCollider(ball, { type: 'sphere', radius: 0.42 }, { layer: 2 });
      physics.addRigidBody(ball, { type: 'dynamic', mass: 1, friction: 0.65, restitution: 0.12 });
      return ball;
    });
    realm.flush();
    const resetBalls = () => {
      balls.forEach((ball, index) => {
        physics.setPosition(ball, ballPositions[index]!);
        physics.setLinearVelocity(ball, [0, 0, 0]);
        physics.setAngularVelocity(ball, [0, 0, 0]);
      });
    };
    runtime.multiverse.createInvocation({
      realmId: realm.realmId,
      targetId,
      cameraSlot: 1,
      clearColor: [0.08, 0.12, 0.18, 1]
    });
    const updateHud = createEditableMeshHud(runtime, targetId, windowId, size);
    updateHud(scene.depth, scene.rightLoaded);

    // Exercise edits and unload/reload even when no keyboard is available in CI.
    if (headless) {
      scene.setDepth(-2);
      const hit = realm.raycast([-0.1, 5, 0], [0, -1, 0], 10, 1)[0];
      if (!hit || hit.distance < 6.8) throw new Error('Edited mesh collider did not update');
      scene.toggleRight();
      if (realm.raycast([2, 5, 0], [0, -1, 0], 10, 1).length !== 0)
        throw new Error('Unloaded region still collides');
      scene.toggleRight();
      if (!realm.raycast([2, 5, 0], [0, -1, 0], 10, 1).length)
        throw new Error('Reloaded region is missing');
      scene.setDepth(-1.2);
    }

    let orbit = true;
    let angle = Math.atan2(cameraPosition[0], cameraPosition[2]);
    const cameraModel = realm.world.getComponent<Model3DComponent>(camera.entityId, 'Model3D')!;
    runtime.on('keyboard', (event) => {
      if (event.type !== 'input' || event.state !== 'pressed' || event.repeat) return;
      if (isKey(event, '1')) scene.setDepth(scene.depth - 0.45);
      else if (isKey(event, '2')) scene.setDepth(scene.depth + 0.45);
      else if (isKey(event, 'r')) scene.setDepth(0);
      else if (isKey(event, 'u')) scene.toggleRight();
      else if (isKey(event, 'b')) resetBalls();
      else if (isKey(event, 'o')) orbit = !orbit;
      else if (isKey(event, 'arrowleft')) angle -= 0.2;
      else if (isKey(event, 'arrowright')) angle += 0.2;
      updateHud(scene.depth, scene.rightLoaded);
      if (windowId !== undefined)
        runtime.platform.window.setTitle(
          windowId,
          `Galfus 3D-16 | height ${scene.depth.toFixed(2)} | right ${scene.rightLoaded ? 'loaded' : 'unloaded'} | 1/2 edit  R reset  U unload  B balls  O orbit`
        );
    });
    runtime.on('tick', ({ dt }) => {
      if (orbit) angle += dt * 0.15;
      cameraModel.setPosition(Math.sin(angle) * 17, 9, Math.cos(angle) * 17);
    });
    console.log(
      '[3d16] 1: dig | 2: raise | R: flatten | U: unload/reload right region | B: reset balls | O: orbit | Arrows: rotate | Esc: exit'
    );
    await runDemoLoop(runtime, { windowId, maxFrames, exitKeys: ['escape', 'q'] });
  } finally {
    runtime.dispose();
  }
}

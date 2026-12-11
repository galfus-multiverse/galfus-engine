import type { Camera2DComponent, MultiverseRuntime, TargetId, WindowId } from '@galfus/engine';
import { Panel, UiRoot, UiText } from '@galfus/ui';

/** Non-interactive instructions and state overlaid on the 3D scene. */
export function createEditableMeshHud(
  runtime: MultiverseRuntime,
  targetId: TargetId,
  windowId: WindowId | undefined,
  size: readonly [number, number]
) {
  const realm = runtime.createRealm2D();
  realm.setShadowConfig({ ambient: 1 });
  const camera = realm.createCamera(
    { orthoScale: size[1], near: -100, far: 100, cameraSlot: 1 },
    { position: [0, 0] }
  );
  runtime.multiverse.createInvocation({
    realmId: realm.realmId,
    targetId,
    cameraSlot: 1,
    zIndex: 10,
    clearColor: [0, 0, 0, 0]
  });
  const root = new UiRoot(runtime, realm, {
    width: size[0],
    height: size[1],
    padding: 0,
    layout: { type: 'free' }
  });
  root.rootPanel.setBackgroundColor([0, 0, 0, 0]);
  const panel = new Panel({
    x: 18,
    y: 18,
    width: 400,
    height: 144,
    padding: 0,
    layout: { type: 'free' }
  })
    .setBackgroundColor([0.035, 0.06, 0.09, 0.88])
    .setBorderColor([0.24, 0.61, 0.49, 1])
    .setBorderWidth(1)
    .setBorderRadius(10);
  root.rootPanel.addChild(panel);
  panel.addText(
    new UiText({
      text: 'EDITABLE MESH LAB',
      x: 16,
      y: 12,
      fontSize: 17,
      color: [0.92, 0.98, 0.93, 1]
    })
  );
  panel.addText(
    new UiText({
      text: '1  Dig    2  Raise    R  Flatten',
      x: 16,
      y: 43,
      fontSize: 13,
      color: [0.78, 0.9, 0.84, 1]
    })
  );
  panel.addText(
    new UiText({
      text: 'U  Unload/reload    B  Reset balls',
      x: 16,
      y: 64,
      fontSize: 13,
      color: [0.78, 0.9, 0.84, 1]
    })
  );
  panel.addText(
    new UiText({
      text: 'O  Auto orbit    Arrows  Rotate    Esc  Exit',
      x: 16,
      y: 85,
      fontSize: 12,
      color: [0.65, 0.8, 0.76, 1]
    })
  );
  const status = new UiText({
    text: '',
    x: 16,
    y: 112,
    fontSize: 12,
    color: [0.95, 0.74, 0.36, 1]
  });
  panel.addText(status);
  if (windowId !== undefined)
    runtime.on('window', (event) => {
      if (event.type !== 'resized' || event.windowId !== windowId) return;
      const component = realm.world.getComponent<Camera2DComponent>(camera.entityId, 'Camera2D');
      if (component) {
        component.desc.orthoScale = event.height;
        component.isDirty = true;
      }
      root.resizeViewport(event.width, event.height);
    });
  return (depth: number, rightLoaded: boolean) =>
    status.setText(
      `HEIGHT ${depth.toFixed(2)}   |   RIGHT REGION ${rightLoaded ? 'LOADED' : 'UNLOADED'}`
    );
}

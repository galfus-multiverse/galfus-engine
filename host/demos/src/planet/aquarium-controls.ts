import type { MultiverseRuntime, TargetId, WindowId } from '@galfus/engine';
import { createUi, UiSwitch } from '@galfus/ui';

type FlowAction = 'toggleInlet' | 'toggleDrain';

/** Controls for the aquarium's continuous source and local drain. */
export function createAquariumControls(
  runtime: MultiverseRuntime,
  targetId: TargetId,
  windowId: WindowId | undefined,
  request: (action: FlowAction) => Promise<number | null>
): () => void {
  const width = 160,
    height = 86;
  const realm = runtime.createRealm2D();
  realm.setShadowConfig({ ambient: 1 });
  realm.createCamera({ orthoScale: height, near: -100, far: 100, cameraSlot: 1 });
  const invocation = runtime.multiverse.createInvocation({
    realmId: realm.realmId,
    targetId,
    cameraSlot: 1,
    zIndex: 10,
    clearColor: [0, 0, 0, 0],
    viewport: {
      anchorX: 'left',
      anchorY: 'top',
      offsetX: { px: 16 },
      offsetY: { px: 16 },
      width: { px: width },
      height: { px: height }
    }
  });
  const ui = createUi(runtime);
  const root = ui.createComponentRoot(realm, {
    width,
    height,
    windowId,
    panel: { backgroundColor: [0.035, 0.06, 0.09, 0.9], borderRadius: [8, 8, 8, 8] },
    layout: { direction: 'column', padding: [12, 12, 12, 12], gap: [4, 4] }
  });
  const addSwitch = (label: string, action: FlowAction) => {
    const toggle = new UiSwitch(root.root, { label, value: true });
    toggle.onChange(async (next) => {
      // Display the last confirmed setting while the worker handles the request.
      toggle.setChecked(!next, false).setReadOnly(true);
      root.flush();
      try {
        const state = await request(action);
        if (root.syncState !== 'disposed') toggle.setChecked(state === 1, false);
      } catch (error) {
        console.error(`[plnt2] ${label}`, error);
      } finally {
        if (root.syncState !== 'disposed') {
          toggle.setReadOnly(false);
          root.flush();
        }
      }
    });
  };
  addSwitch('Water inlet', 'toggleInlet');
  addSwitch('Drain', 'toggleDrain');
  root.flush();
  return () => {
    ui.dispose();
    runtime.multiverse.destroyInvocation(invocation);
  };
}

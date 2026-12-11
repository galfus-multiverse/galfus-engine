import type { PointerEvent } from '@galfus/transport-types';
import { getScrollY } from '../common/options';

/** Orbit with the secondary pointer button and zoom with the wheel. */
export function createAsteroidOrbit(windowId?: number) {
  let yaw = Math.atan2(26, 32);
  let pitch = Math.atan2(22, Math.hypot(26, 32));
  let distance = Math.hypot(26, 22, 32);
  let dragging: number | undefined;
  let last: readonly [number, number] = [0, 0];
  return {
    cancel() {
      dragging = undefined;
    },
    pointer(event: PointerEvent) {
      if (windowId !== undefined && event.windowId !== windowId) return;
      if (event.type === 'scroll') {
        const delta = getScrollY(event.delta);
        if (Number.isFinite(delta)) {
          const steps = 'pixels' in event.delta ? delta / 40 : delta;
          distance = Math.max(6, Math.min(80, distance * Math.exp(-0.12 * steps)));
        }
      } else if (event.type === 'button' && event.button === 'secondary') {
        if (event.state === 'pressed' && dragging === undefined) {
          dragging = event.pointerId;
          last = event.position;
        } else if (event.state === 'released' && dragging === event.pointerId) {
          dragging = undefined;
        }
      } else if (event.pointerId === dragging) {
        if (event.type === 'move') {
          yaw -= (event.position[0] - last[0]) * 0.007;
          pitch = Math.max(-1.45, Math.min(1.45, pitch + (event.position[1] - last[1]) * 0.007));
          last = event.position;
        } else if (event.type === 'cancel' || event.type === 'leave') {
          dragging = undefined;
        }
      }
    },
    get position(): [number, number, number] {
      const horizontal = Math.cos(pitch) * distance;
      return [Math.sin(yaw) * horizontal, Math.sin(pitch) * distance, Math.cos(yaw) * horizontal];
    }
  };
}

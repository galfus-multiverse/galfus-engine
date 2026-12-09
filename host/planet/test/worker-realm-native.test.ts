import { describe, expect, test } from 'bun:test';
import { Realm3D } from '@galfus/engine';
import { createBunTransport } from '@galfus/transport-bun';
import { PlanetWorkerClient, PlanetWorkerRealmAdapter, PlanetWorkerRuntime } from '../src';
import type {
  PlanetWorkerConfig,
  PlanetWorkerPort,
  PlanetWorkerRequest,
  PlanetWorkerResponse
} from '../src';

class LocalPort implements PlanetWorkerPort {
  private readonly runtime = new PlanetWorkerRuntime();
  private readonly messages = new Set<(event: MessageEvent) => void>();
  private readonly failures = new Set<(event: Event) => void>();
  afterResponse?: (request: PlanetWorkerRequest, response: PlanetWorkerResponse) => void;
  postMessage(message: unknown): void;
  postMessage(message: unknown, transfer: ArrayBuffer[]): void;
  postMessage(message: unknown): void {
    const request = structuredClone(message) as PlanetWorkerRequest;
    queueMicrotask(() => {
      const result = this.runtime.handle(request);
      const response = structuredClone(result.response, { transfer: result.transfer });
      for (const listener of this.messages) listener({ data: response } as MessageEvent);
      this.afterResponse?.(request, response);
    });
  }
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  addEventListener(type: 'error' | 'messageerror', listener: (event: Event) => void): void;
  addEventListener(
    type: string,
    listener: ((event: MessageEvent) => void) | ((event: Event) => void)
  ): void {
    if (type === 'message') this.messages.add(listener as (event: MessageEvent) => void);
    else this.failures.add(listener as (event: Event) => void);
  }
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'error' | 'messageerror', listener: (event: Event) => void): void;
  removeEventListener(
    type: string,
    listener: ((event: MessageEvent) => void) | ((event: Event) => void)
  ): void {
    if (type === 'message') this.messages.delete(listener as (event: MessageEvent) => void);
    else this.failures.delete(listener as (event: Event) => void);
  }
}
const config: PlanetWorkerConfig = {
  materials: [
    {
      id: 1,
      name: 'soil',
      density: 1,
      hardness: 1,
      porosity: 0.5,
      permeability: 1,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    }
  ],
  generator: { type: 'flat', materialId: 1, height: 0, compactionDepth: 10 },
  chunkSize: 4,
  maxChunks: 8,
  liquid: { stepSeconds: 0.1, gravity: { type: 'constant', vector: [0, -1, 0] } },
  phase: { primaryDensity: 1, secondaryDensity: 0.5, secondaryViscosity: 1, separationRate: 1 },
  scheduler: { maxPending: 1 }
};
const native = process.env.GALFUS_TEST_NATIVE_PHYSICS === '1' ? describe : describe.skip;
native('worker Realm3D adapter', () => {
  test('publishes terrain and liquid, recovers flush failure and rebuilds the collider', async () => {
    const port = new LocalPort(),
      client = new PlanetWorkerClient(port);
    await client.request({ kind: 'init', config });
    const transport = createBunTransport({ headless: true }),
      realm = new Realm3D(984);
    realm.bindEngine(transport.engine);
    const materialId = realm.createMaterial({ baseColor: [1, 1, 1, 1] }).materialId;
    const adapter = new PlanetWorkerRealmAdapter(client, realm, materialId, 4, 1, {
      solid: { connectivity: 0 }
    });
    const liquid = new PlanetWorkerRealmAdapter(client, realm, materialId, 4, 1, {
      surface: 'primary'
    });
    try {
      adapter.addRegion([0, -1, 0]);
      expect(await adapter.sync()).toBe(1);
      expect(adapter.stats().lastUploadBytes).toBeGreaterThan(0);
      expect(adapter.stats().pendingRegions).toBe(0);
      const hit = () => realm.raycast([1.5, 2, 1.5], [0, -1, 0], 8)[0]?.distance;
      expect(hit()).toBeCloseTo(2, 2);
      await client.request({
        kind: 'solid',
        operation: 'remove',
        position: [1, -1, 1],
        amount: 255
      });
      const original = realm.flush.bind(realm);
      realm.flush = () => {
        original();
        throw new Error('worker flush failure');
      };
      await expect(adapter.sync()).rejects.toThrow('worker flush failure');
      expect(adapter.pendingCount).toBe(1);
      expect(adapter.getRegion([0, -1, 0])?.publishedRevision).toBeNull();
      realm.flush = original;
      expect(await adapter.sync()).toBe(1);
      expect(hit()!).toBeGreaterThan(2.1);
      expect(adapter.getRegion([0, -1, 0])?.publishedRevision).toBe(client.revision);
      await client.request({
        kind: 'liquid',
        phase: 'primary',
        compartment: 'free',
        operation: 'add',
        position: [1, 0, 1],
        amount: 0.5
      });
      liquid.addRegion([0, 0, 0]);
      expect(await liquid.sync()).toBe(1);
      expect(liquid.getRegion([0, 0, 0])?.geometryId).toBeDefined();
      expect(liquid.getRegion([0, 0, 0])?.collider).toBeUndefined();
      liquid.removeRegion([0, 0, 0]);
      expect(await liquid.sync()).toBe(1);
    } finally {
      liquid.dispose();
      adapter.dispose();
      await client.request({ kind: 'dispose' });
      client.close();
      realm.dispose();
      transport.dispose();
    }
  });
  test('does not publish a snapshot superseded before the await resumes', async () => {
    const port = new LocalPort(),
      client = new PlanetWorkerClient(port);
    await client.request({ kind: 'init', config });
    const transport = createBunTransport({ headless: true }),
      realm = new Realm3D(985);
    realm.bindEngine(transport.engine);
    const materialId = realm.createMaterial({ baseColor: [1, 1, 1, 1] }).materialId;
    const adapter = new PlanetWorkerRealmAdapter(client, realm, materialId, 4, 1);
    try {
      adapter.addRegion([0, -1, 0]);
      let edit: Promise<unknown> | undefined;
      port.afterResponse = (request) => {
        if (request.command.kind !== 'mesh') return;
        port.afterResponse = undefined;
        edit = client.request({
          kind: 'solid',
          operation: 'remove',
          position: [1, -1, 1],
          amount: 255
        });
      };
      expect(await adapter.sync()).toBe(0);
      expect(adapter.pendingCount).toBe(1);
      expect(adapter.getRegion([0, -1, 0])?.geometryId).toBeUndefined();
      await edit;
      expect(await adapter.sync()).toBe(1);
      expect(adapter.getRegion([0, -1, 0])?.publishedRevision).toBe(client.revision);
    } finally {
      adapter.dispose();
      await client.request({ kind: 'dispose' });
      client.close();
      realm.dispose();
      transport.dispose();
    }
  });
});

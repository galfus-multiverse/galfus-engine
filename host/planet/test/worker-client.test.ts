import { expect, test } from 'bun:test';
import { PlanetWorkerClient, PlanetWorkerError, servePlanetWorker } from '../src';
import type { PlanetWorkerPort, PlanetWorkerRequest } from '../src';

class DeferredPort implements PlanetWorkerPort {
  readonly sent: PlanetWorkerRequest[] = [];
  private readonly messages = new Set<(event: MessageEvent) => void>();
  private readonly failures = new Set<(event: Event) => void>();
  postMessage(message: unknown): void;
  postMessage(message: unknown, transfer: ArrayBuffer[]): void;
  postMessage(message: unknown): void {
    this.sent.push(message as PlanetWorkerRequest);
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
  emit(data: unknown): void {
    for (const listener of this.messages) listener({ data } as MessageEvent);
  }
  fail(): void {
    for (const listener of this.failures) listener({} as Event);
  }
}

test('client bounds in-flight work, invalidates snapshots and synchronizes stale revisions', async () => {
  const port = new DeferredPort(),
    client = new PlanetWorkerClient(port);
  const init = client.request({ kind: 'stats' });
  expect(client.inFlight).toBe(true);
  await expect(client.request({ kind: 'stats' })).rejects.toMatchObject({ code: 'busy' });
  port.emit({ id: 1, ok: true, revision: 4, result: {} });
  expect((await init).revision).toBe(4);
  expect(client.isCurrent(4)).toBe(true);
  const edit = client.request({
    kind: 'solid',
    operation: 'remove',
    position: [0, 0, 0],
    amount: 1
  });
  expect(client.isCurrent(4)).toBe(false);
  expect(port.sent[1]?.expectedRevision).toBe(4);
  port.emit({ id: 2, ok: false, revision: 5, error: { code: 'stale', message: 'changed' } });
  await expect(edit).rejects.toMatchObject({ code: 'stale' });
  expect(client.isCurrent(4)).toBe(false);
  expect(client.isCurrent(5)).toBe(true);
  const pending = client.request({ kind: 'stats' });
  client.close();
  await expect(pending).rejects.toBeInstanceOf(PlanetWorkerError);
  await expect(client.request({ kind: 'stats' })).rejects.toMatchObject({ code: 'closed' });
});

test('client rejects in-flight work when the worker fails', async () => {
  const port = new DeferredPort(),
    client = new PlanetWorkerClient(port);
  const pending = client.request({ kind: 'stats' });
  port.fail();
  await expect(pending).rejects.toMatchObject({ code: 'worker' });
  expect(client.inFlight).toBe(false);
  await expect(client.request({ kind: 'stats' })).rejects.toMatchObject({ code: 'closed' });
});

test('MessagePort transport starts automatically and transfers chunk snapshots', async () => {
  const channel = new MessageChannel();
  const detach = servePlanetWorker(channel.port1);
  const client = new PlanetWorkerClient(channel.port2);
  try {
    await client.request({
      kind: 'init',
      config: {
        materials: [
          {
            id: 1,
            name: 'soil',
            density: 1,
            hardness: 1,
            porosity: 0,
            permeability: 0,
            compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
          }
        ],
        generator: { type: 'flat', materialId: 1, height: 0, compactionDepth: 1 },
        chunkSize: 2,
        maxChunks: 2,
        liquid: { stepSeconds: 0.1, gravity: { type: 'constant', vector: [0, -1, 0] } },
        scheduler: { maxPending: 1 }
      }
    });
    const chunk = await client.request({ kind: 'chunk', coord: [0, -1, 0] });
    expect(chunk.value.occupancy).toBeInstanceOf(Uint8Array);
    expect([...chunk.value.occupancy]).toEqual(new Array(8).fill(255));
    await client.request({ kind: 'dispose' });
  } finally {
    client.close();
    detach();
    channel.port1.close();
    channel.port2.close();
  }
});

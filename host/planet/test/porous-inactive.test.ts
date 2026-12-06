import { describe, expect, test } from 'bun:test';
import { computePorousExchange } from '../src/liquid-porous';
import type { LiquidSimulation } from '../src/liquid';

describe('inactive porous exchange', () => {
  test.each(['dry', 'sealed'] as const)('%s snapshots return independent inventories', (mode) => {
    const free = new Float64Array(mode === 'dry' ? [0, 0] : [0.5, 0]);
    const pore = new Float64Array(mode === 'dry' ? [0, 0] : [0, 0.2]);
    const primaryAvailable = new Float64Array([0.3, 0, 0, 0.1]);
    const input = {
      liquid: { world: { chunkSize: 1, cellSize: 1 } } as LiquidSimulation,
      regions: [
        [0, 0, 0],
        [1, 0, 0]
      ] as const,
      free,
      pore,
      freeCapacity: new Float64Array([1, 1]),
      poreCapacity: new Float64Array([0.5, 0.5]),
      permeability: new Float64Array(mode === 'dry' ? [1, 1] : [0, 0]),
      primaryAvailable,
      phaseViscosity: new Float64Array([1, 1, 1, 1]),
      minSecondaryPermeability: 0.5,
      captureTransfers: true
    };
    const result = computePorousExchange(input);
    expect([...result.free]).toEqual([...free]);
    expect([...result.pore]).toEqual([...pore]);
    expect(result.free).not.toBe(free);
    expect(result.pore).not.toBe(pore);
    expect(result.transfers).toEqual([]);
    expect([...primaryAvailable]).toEqual([0.3, 0, 0, 0.1]);
    expect(result.workBytes).toBe(32);
  });
});

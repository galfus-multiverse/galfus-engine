import type {
  PlanetWorkerCommand,
  PlanetWorkerPort,
  PlanetWorkerResponse,
  PlanetWorkerResults
} from './worker-types';

export class PlanetWorkerError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'PlanetWorkerError';
  }
}
export interface PlanetWorkerResult<K extends keyof PlanetWorkerResults> {
  readonly revision: number | null;
  readonly value: PlanetWorkerResults[K];
}
type Pending = {
  id: number;
  resolve: (value: PlanetWorkerResult<keyof PlanetWorkerResults>) => void;
  reject: (reason: Error) => void;
};

/** One in-flight request; callers retry rejected work and own the supplied Worker. */
export class PlanetWorkerClient {
  private revisionValue: number | null = null;
  private nextId = 1;
  private pending?: Pending;
  private closed = false;
  private readonly onMessage = (event: MessageEvent) => {
    const response = event.data as PlanetWorkerResponse;
    const pending = this.pending;
    if (!pending) return;
    if (
      !response ||
      response.id !== pending.id ||
      typeof response.ok !== 'boolean' ||
      !(
        response.revision === null ||
        (Number.isSafeInteger(response.revision) && response.revision >= 0)
      )
    ) {
      this.close(new PlanetWorkerError('protocol', 'Unexpected worker response'));
      return;
    }
    this.pending = undefined;
    this.revisionValue = response.revision;
    if (response.ok)
      pending.resolve({
        revision: response.revision,
        value: response.result as PlanetWorkerResults[keyof PlanetWorkerResults]
      });
    else
      pending.reject(
        new PlanetWorkerError(
          response.error?.code ?? 'protocol',
          response.error?.message ?? 'Invalid worker error'
        )
      );
  };
  private readonly onFailure = () =>
    this.close(new PlanetWorkerError('worker', 'Worker failed or sent an unreadable message'));
  constructor(private readonly port: PlanetWorkerPort) {
    port.addEventListener('message', this.onMessage);
    port.addEventListener('error', this.onFailure);
    port.addEventListener('messageerror', this.onFailure);
    port.start?.();
  }
  get revision(): number | null {
    return this.revisionValue;
  }
  get inFlight(): boolean {
    return !!this.pending;
  }
  /** True only for a snapshot from the latest revision observed by this client. */
  isCurrent(revision: number): boolean {
    return !this.closed && !this.pending && revision === this.revisionValue;
  }
  request<C extends PlanetWorkerCommand>(command: C): Promise<PlanetWorkerResult<C['kind']>> {
    if (this.closed)
      return Promise.reject(new PlanetWorkerError('closed', 'Worker client is closed'));
    if (this.pending)
      return Promise.reject(new PlanetWorkerError('busy', 'Worker request already in flight'));
    if (!Number.isSafeInteger(this.nextId))
      return Promise.reject(new PlanetWorkerError('limit', 'Worker request IDs exhausted'));
    if (command.kind !== 'init' && command.kind !== 'stats' && this.revisionValue === null)
      return Promise.reject(
        new PlanetWorkerError('uninitialized', 'Worker has not been initialized')
      );
    const id = this.nextId++,
      expectedRevision =
        command.kind === 'init' || command.kind === 'stats'
          ? undefined
          : (this.revisionValue ?? undefined);
    return new Promise((resolve, reject) => {
      this.pending = { id, resolve: resolve as Pending['resolve'], reject };
      try {
        this.port.postMessage({ id, expectedRevision, command });
      } catch (error) {
        this.pending = undefined;
        reject(error);
      }
    });
  }
  /** Detach listeners and reject pending work; this does not terminate the caller-owned Worker. */
  close(reason = new PlanetWorkerError('closed', 'Worker client is closed')): void {
    if (this.closed) return;
    this.closed = true;
    this.port.removeEventListener('message', this.onMessage);
    this.port.removeEventListener('error', this.onFailure);
    this.port.removeEventListener('messageerror', this.onFailure);
    this.pending?.reject(reason);
    this.pending = undefined;
  }
}

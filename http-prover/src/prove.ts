import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { ProverConfig } from './config.js';
import { InputError } from './errors.js';
import { SunspotDaemon, type SunspotdReady } from './sunspotd.js';
import type { CircuitInputs } from './witness.js';

export type ProofNetwork = 'stellar';

export interface ProofBundle {
  proof: Buffer;
  publicInputs: Buffer;
  /** Sunspot's complete serialized gnark public witness, required by Stellar verifiers. */
  publicWitness: Buffer;
}

/** Thrown when the wait queue is full; the HTTP layer maps it to 503 + Retry-After. */
export class QueueFullError extends Error {
  constructor(public readonly queued: number) {
    super(`prover queue is full (${queued} waiting)`);
    this.name = 'QueueFullError';
  }
}

/**
 * Solves the circuit in a worker thread (noir_js WASM) and proves with the resident sunspotd
 * Groth16 prover. Jobs are gated to `maxConcurrency` at a time with a bounded wait queue.
 */
export class Prover {
  private worker?: Worker;
  readonly sunspotd: SunspotDaemon;
  private nextId = 1;
  private pending = new Map<number, { worker: Worker; resolve: (w: Uint8Array) => void; reject: (e: Error) => void }>();
  private running = 0;
  private queue: Array<() => void> = [];

  constructor(private readonly cfg: ProverConfig) {
    this.sunspotd = new SunspotDaemon(cfg);
  }

  /** Start the Stellar prover now (loads the proving key) instead of on the first request. */
  startStellar(): Promise<SunspotdReady> {
    return this.sunspotd.start();
  }

  get stats() {
    return { inFlight: this.running, queued: this.queue.length, maxConcurrency: this.cfg.maxConcurrency, maxQueue: this.cfg.maxQueue };
  }

  async prove(inputs: CircuitInputs, _network: ProofNetwork = 'stellar'): Promise<ProofBundle> {
    await this.acquire();
    try {
      const witness = await this.solve(inputs, 'stellar');
      return await this.runSunspot(witness);
    } finally {
      this.release();
    }
  }

  async close(): Promise<void> {
    await Promise.all([this.worker?.terminate(), this.sunspotd.close()]);
  }

  private solve(inputs: CircuitInputs, _network: ProofNetwork): Promise<Uint8Array> {
    const id = this.nextId++;
    const worker = (this.worker ??= this.createWorker(resolve(this.cfg.sunspotAcirPath)));
    // Keep the process alive while a solve is in flight; the worker is unref'd when idle so an
    // otherwise-finished process (tests, CLI use) can exit without an explicit close().
    worker.ref();
    return new Promise<Uint8Array>((resolve, reject) => {
      this.pending.set(id, { worker, resolve, reject });
      worker.postMessage({ id, inputs });
    }).finally(() => {
      if (![...this.pending.values()].some((p) => p.worker === worker)) worker.unref();
    });
  }

  private createWorker(circuitJson: string): Worker {
    const workerFile = fileURLToPath(new URL(
      import.meta.url.endsWith('.ts') ? './solver.worker.ts' : './solver.worker.js',
      import.meta.url,
    ));
    const worker = new Worker(workerFile, {
      workerData: { circuitJson },
    });
    worker.on('message', (m: { id: number; witness?: Uint8Array; error?: string }) => {
      const p = this.pending.get(m.id);
      if (!p || p.worker !== worker) return;
      this.pending.delete(m.id);
      if (m.witness) p.resolve(m.witness);
      else p.reject(new InputError(`circuit rejected the inputs: ${m.error}`));
    });
    worker.on('error', (e) => {
      for (const [id, p] of this.pending) {
        if (p.worker === worker) {
          p.reject(e);
          this.pending.delete(id);
        }
      }
    });
    worker.unref();
    return worker;
  }

  /** The witness never touches the disk here; sunspotd keeps it on its work dir for the prove. */
  private async runSunspot(witness: Uint8Array): Promise<ProofBundle> {
    if (!this.cfg.sunspotPkPath) throw new Error('Stellar proving is not configured; set SUNSPOT_PK_PATH or SUNSPOT_PK_URL');
    const { proof, publicWitness } = await this.sunspotd.prove(witness);
    return { proof, publicWitness, publicInputs: publicWitness };
  }



  private acquire(): Promise<void> {
    if (this.running < this.cfg.maxConcurrency) {
      this.running++;
      return Promise.resolve();
    }
    if (this.queue.length >= this.cfg.maxQueue) return Promise.reject(new QueueFullError(this.queue.length));
    return new Promise((resolve) => this.queue.push(() => { this.running++; resolve(); }));
  }

  private release(): void {
    this.running--;
    this.queue.shift()?.();
  }
}

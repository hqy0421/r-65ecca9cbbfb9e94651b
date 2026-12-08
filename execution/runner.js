import { findLayer } from '../artwork/document.js';
import { encodePlate } from '../geometry/packet.js';
import { identity, checkSignal } from './plan.js';

let mainKernel;

async function onPage(job, layer, signal) {
  const queuedAt = performance.now();
  const cold = !mainKernel;
  if (!mainKernel) {
    mainKernel = import('../geometry/kernel.js').catch(error => {
      mainKernel = null;
      throw error;
    });
  }
  const kernel = await mainKernel;
  checkSignal(signal);
  const packet = encodePlate(layer);
  const ready = performance.now();
  const result = kernel.tracePlate(packet, job.quality);
  const finished = performance.now();
  return {
    ...identity(job),
    result,
    trace: {
      mode: 'main',
      slot: 0,
      cold,
      detached: false,
      queuedAt,
      sentAt: ready,
      received: ready,
      ready,
      finished,
      returnedAt: finished,
      bytesIn: packet.coords.byteLength + packet.stops.byteLength,
      bytesOut: result.samples.byteLength + result.offsets.byteLength,
      timeOrigin: performance.timeOrigin,
      resources: [],
    },
  };
}

export async function executePlan(options) {
  const { document, plan, pool, mode, signal, onProgress, onReceipt, withdrawals } = options;
  const dropped = job => Boolean(withdrawals?.hasJob?.(job));
  checkSignal(signal);
  if (mode === 'worker') {
    await Promise.all(plan.jobs.map(async job => {
      if (dropped(job)) return;
      const layer = findLayer(document, job.layerId);
      let receipt;
      try {
        receipt = await pool.submit(
          job,
          () => encodePlate(layer),
          signal,
          (done, total) => onProgress(job, done, total),
        );
      } catch (error) {
        // A plate withdrawn while its job was queued or on a station settles
        // its own promise with a withdrawal/abort outcome. The rest of the
        // run must keep going.
        if (dropped(job)) return;
        throw error;
      }
      if (dropped(job)) return;
      checkSignal(signal);
      onReceipt(job, receipt);
    }));
    return;
  }
  if (mode !== 'main') throw new RangeError('Unknown execution lane');
  for (const job of plan.jobs) {
    if (dropped(job)) continue;
    await new Promise(resolve => setTimeout(resolve, 0));
    checkSignal(signal);
    if (dropped(job)) continue;
    const receipt = await onPage(job, findLayer(document, job.layerId), signal);
    if (dropped(job)) continue;
    checkSignal(signal);
    onReceipt(job, receipt);
  }
}

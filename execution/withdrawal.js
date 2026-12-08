// Run-scoped plate withdrawal.
//
// While a whole-drawing proof is running, the plate maker may hide one plate
// in the plate panel. That plate is withdrawn from *this* tracing only: the
// shared run signal stays alive so every other plate keeps the computation it
// already finished or is finishing. A withdrawn job never reaches the proof
// assembly and therefore can never reach a cutting ticket.

export class PlateWithdrawn extends Error {
  constructor(job) {
    super('Plate withdrawn from this tracing: ' + job.layerId);
    this.name = 'PlateWithdrawn';
    this.jobId = job.id;
    this.layerId = job.layerId;
  }
}

export function isPlateWithdrawn(error) {
  return error?.name === 'PlateWithdrawn';
}

export class PlateWithdrawals {
  constructor(jobs = []) {
    this.byJob = new Map(jobs.map(job => [job.id, job]));
    this.byLayer = new Map(jobs.map(job => [job.layerId, job]));
    this.jobIds = new Set();
    this.layerIds = new Set();
  }

  // Marks the planned job for `layerId` as withdrawn. Returns the job, or
  // null when the layer was not part of this run (for example it was already
  // hidden when the run started). Idempotent.
  withdrawLayer(layerId) {
    const job = this.byLayer.get(layerId);
    if (!job) return null;
    this.jobIds.add(job.id);
    this.layerIds.add(layerId);
    return job;
  }

  withdrawJob(jobId) {
    const job = this.byJob.get(jobId);
    if (!job) return null;
    this.jobIds.add(job.id);
    this.layerIds.add(job.layerId);
    return job;
  }

  hasJob(job) {
    return this.jobIds.has(job.id);
  }

  hasLayer(layerId) {
    return this.layerIds.has(layerId);
  }

  get size() {
    return this.jobIds.size;
  }

  // True when every planned plate was withdrawn, leaving no deliverable.
  get allWithdrawn() {
    return this.byJob.size > 0 && this.jobIds.size === this.byJob.size;
  }

  remaining(jobs = [...this.byJob.values()]) {
    return jobs.filter(job => !this.jobIds.has(job.id));
  }
}

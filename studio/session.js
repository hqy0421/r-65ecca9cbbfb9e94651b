import { DrawingDesk } from '../artwork/editor.js';
import { loadSample } from '../artwork/samples.js';
import { planRun, cancelled, checkSignal } from '../execution/plan.js';
import { executePlan } from '../execution/runner.js';
import { StationPool } from '../execution/pool.js';
import { PlateWithdrawals } from '../execution/withdrawal.js';
import { ProofAssembly, currentProof } from '../proof/assembly.js';
import { pickProof } from '../proof/picking.js';
import { CutQueue } from '../press/transport.js';
import { prepareProgram, releaseDecision } from '../press/program.js';
import { MACHINES, sameMachine, validateMachine } from '../press/machine.js';
import { PageClock, settleFrame } from '../timing/window.js';
import { RunLedger } from '../timing/ledger.js';

export class StudioSession extends EventTarget {
  constructor(dependencies = {}) {
    super();
    this.desk = new DrawingDesk(loadSample('wrapping'));
    this.pool = dependencies.pool ?? new StationPool();
    this.clock = dependencies.clock ?? new PageClock();
    this.ledger = new RunLedger();
    this.queue = new CutQueue();
    this.machine = MACHINES.paper;
    this.estimate = null;
    this.quality = 'press';
    this.mode = 'worker';
    this.proof = null;
    this.pick = null;
    this.active = null;
    this.lastMessage = 'Ready to trace';
    this.serial = 0;
    this.desk.subscribe(event => {
      if (event.type === 'revision') this.handleDeskRevision(event.detail, event.meta);
      this.emit(event.type);
    });
  }

  // A visibility toggle that hides a plate belonging to the run currently in
  // flight withdraws that plate from THIS run instead of cancelling the whole
  // tracing. Every other plate keeps the run and its completed/in-flight work.
  handleDeskRevision(label, meta) {
    if (this.withdrawActivePlate(meta)) return;
    this.cancel(label);
    this.proof = null;
    this.pick = null;
    this.lastMessage = label;
  }

  withdrawActivePlate(meta) {
    const state = this.active;
    if (!state || !meta || meta.kind !== 'visibility' || meta.visible !== false) {
      return false;
    }
    const job = state.withdrawals.withdrawLayer(meta.layerId);
    if (!job) return false;
    state.assembly.withdrawJob(job.id);
    this.pool.withdrawJob(job);
    state.progress.delete(job.id);
    const layer = this.desk.document.layers.find(item => item.id === meta.layerId);
    const name = layer?.label ?? meta.layerId;
    state.withdrawnNames = state.withdrawnNames ?? [];
    state.withdrawnNames.push(name);
    this.lastMessage = 'Withdrew ' + name + ' from this tracing';
    this.emit('withdrawal');
    return true;
  }

  emit(topic) {
    this.dispatchEvent(new CustomEvent('change', { detail: topic }));
  }

  sample(key) {
    this.desk.replace(loadSample(key));
  }

  setQuality(value) {
    if (value === this.quality) return;
    if (!['draft', 'press', 'loupe'].includes(value)) throw new Error('Unknown grade');
    this.cancel('Changed grade');
    this.quality = value;
    this.proof = null;
    this.pick = null;
    this.lastMessage = 'Trace the new sampling grade';
    this.emit('grade');
  }

  setMode(value) {
    if (!['auto', 'worker', 'main'].includes(value)) throw new Error('Unknown lane');
    this.mode = value;
    this.emit('mode');
  }

  cancel(reason = 'Stopped at the bench') {
    if (!this.active) return false;
    const { controller, windowStart } = this.active;
    this.active = null;
    controller.abort(reason);
    this.clock.discard(windowStart);
    this.lastMessage = reason;
    this.emit('cancel');
    return true;
  }

  async run(requested = this.mode) {
    this.cancel('Superseded by a new tracing');
    const { desk, quality } = this;
    const document = desk.document;
    const plan = planRun(document, desk.revision, quality, ++this.serial);
    const choice = this.ledger.choose(plan);
    const mode = requested === 'auto' ? choice.mode : requested;
    const assembly = new ProofAssembly(plan);
    const withdrawals = new PlateWithdrawals(plan.jobs);
    const controller = new AbortController();
    const { signal } = controller;
    const state = {
      controller,
      plan,
      mode,
      assembly,
      withdrawals,
      withdrawnNames: [],
      progress: new Map(plan.jobs.map(job => [job.id, { done: 0, total: job.paths }])),
      windowStart: this.clock.open(),
    };
    this.active = state;
    this.proof = null;
    this.pick = null;
    this.lastMessage = requested === 'auto' ? choice.reason : 'Tracing on ' + mode;
    this.emit('start');
    const onProgress = (job, done, total) => {
      if (this.active !== state) return;
      if (withdrawals.hasJob(job)) return;
      state.progress.set(job.id, { done, total });
      this.emit('progress');
    };
    try {
      await executePlan({
        document, plan, pool: this.pool, mode, signal, withdrawals,
        onProgress,
        onReceipt(job, receipt) {
          assembly.accept(job, receipt);
          onProgress(job, job.paths, job.paths);
        },
      });
      await settleFrame();
      checkSignal(signal);
      if (this.active !== state) throw cancelled();
      const proof = assembly.finish();
      if (withdrawals.size > 0) {
        // Every revision bump since the plan was drawn was a visibility toggle
        // withdrawing exactly the plates missing from this proof; the geometry
        // of the remaining plates is the geometry this run traced. Adopt the
        // current revision so the retained computation stays billable.
        proof.revision = desk.revision;
      }
      if (!currentProof(proof, desk, this.quality)) throw cancelled('Drawing changed');
      const measurement = this.clock.close(state.windowStart);
      this.ledger.append(plan, mode, proof, measurement);
      this.proof = proof;
      this.pick = null;
      if (withdrawals.allWithdrawn) {
        this.lastMessage = 'All plates withdrawn — show a plate and trace again';
      } else if (withdrawals.size > 0) {
        this.lastMessage = 'Tracing complete · ' + withdrawals.size +
          ' plate' + (withdrawals.size === 1 ? '' : 's') + ' withdrawn';
      } else {
        this.lastMessage = 'Tracing complete';
      }
      return proof;
    } catch (error) {
      controller.abort(error.message);
      this.clock.discard(state.windowStart);
      if (this.active === state) this.lastMessage = error.message;
      throw error;
    } finally {
      if (this.active === state) {
        this.active = null;
        this.emit('finish');
      }
    }
  }

  probe(x, y, tolerance) {
    if (!currentProof(this.proof, this.desk, this.quality)) {
      throw new Error('Trace this revision before using the probe');
    }
    this.pick = pickProof(this.proof, x, y, tolerance);
    if (this.pick) this.desk.select(this.pick.layerId);
    this.emit('probe');
    return this.pick;
  }

  decision() {
    return this.queue.decision(this.proof, this.desk, this.quality);
  }

  configureMachine(settings) {
    const next = validateMachine(settings);
    if (sameMachine(this.machine, next)) return;
    this.machine = next;
    this.lastMessage = 'Applied machine settings for the next ticket';
    this.emit('machine');
  }

  getEstimate() {
    const { proof, desk, quality, machine } = this;
    if (!releaseDecision(proof, desk, quality).ok) {
      this.estimate = null;
      return null;
    }
    if (this.estimate?.proof !== proof || this.estimate.machine !== machine) {
      this.estimate = { proof, machine, program: prepareProgram(proof, machine) };
    }
    return this.estimate.program;
  }

  release() {
    const entry = this.queue.issue(this.proof, this.desk, this.quality, this.machine);
    this.lastMessage = 'Issued cutting ticket ' + entry.number;
    this.emit('ticket');
    return entry;
  }

  dispose() {
    this.cancel('Bench closed');
    this.pool.close();
    this.clock.dispose();
  }
}

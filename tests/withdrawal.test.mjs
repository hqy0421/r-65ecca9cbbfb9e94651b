import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DrawingDesk } from '../artwork/editor.js';
import { registerSheet, rosetteSheet } from '../artwork/samples.js';
import { planRun } from '../execution/plan.js';
import { StationPool } from '../execution/pool.js';
import { PlateWithdrawals } from '../execution/withdrawal.js';
import { executePlan } from '../execution/runner.js';
import { encodePlate } from '../geometry/packet.js';
import { tracePlate } from '../geometry/kernel.js';
import { trimSides } from '../geometry/measure.js';
import { ProofAssembly } from '../proof/assembly.js';
import { releaseDecision } from '../press/program.js';
import { contourFile } from '../press/traveller.js';
import { StudioSession } from '../studio/session.js';

// Node has no animation frame or document; the session clock only needs them
// as timers and a visibility flag.
globalThis.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 0);
globalThis.cancelAnimationFrame = id => clearTimeout(id);
globalThis.document ??= { visibilityState: 'visible' };

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate, timeout = 3000, label = 'condition') {
  const started = Date.now();
  while (true) {
    let satisfied = false;
    try {
      satisfied = Boolean(predicate());
    } catch {
      satisfied = false;
    }
    if (satisfied) return;
    if (Date.now() - started > timeout) throw new Error('Timed out waiting for ' + label);
    await tick(5);
  }
}

function registerDesk() {
  const desk = new DrawingDesk(registerSheet());
  return desk;
}

function makeReceipt(desk, plan, job) {
  return {
    id: job.id,
    runId: job.runId,
    layerId: job.layerId,
    result: tracePlate(encodePlate(desk.document.layers[job.order]), job.quality),
    trace: {},
  };
}

// A station whose work is delivered by the test. Real kernel results are
// produced from the encoded packet, so validation and cutting stay real.
class ManualStation {
  constructor() {
    this.messages = [];
    this.onmessage = null;
    this.onerror = null;
    this.closed = false;
  }
  postMessage(message) {
    this.messages.push(message);
  }
  terminate() {
    this.closed = true;
  }
  workForJob(jobId) {
    return this.messages.find(message => message.kind === 'work' && message.job.id === jobId) ?? null;
  }
  stopForJob(jobId) {
    return this.messages.find(message => message.kind === 'stop' && message.id === jobId) ?? null;
  }
  deliverDone(work) {
    const result = tracePlate(work.packet, work.job.quality);
    this.onmessage({
      data: {
        kind: 'done',
        id: work.job.id,
        runId: work.job.runId,
        layerId: work.job.layerId,
        result,
        trace: { mode: 'worker', slot: 1, cold: false, detached: true, resources: [] },
      },
    });
  }
  deliverCancelled(work) {
    this.onmessage({
      data: {
        kind: 'cancelled',
        id: work.job.id,
        runId: work.job.runId,
        layerId: work.job.layerId,
        reason: 'stopped',
      },
    });
  }
}

function manualPool(size = 2) {
  const stations = [];
  const pool = new StationPool(size, () => {
    const station = new ManualStation();
    stations.push(station);
    return station;
  });
  return { pool, stations };
}

function sessionWithPool(pool) {
  return new StudioSession({ pool });
}

test('PlateWithdrawals tracks only jobs that belonged to the run', () => {
  const plan = planRun(registerSheet(), 1, 'press', 1);
  const withdrawals = new PlateWithdrawals(plan.jobs);
  assert.equal(withdrawals.withdrawLayer('lake').layerId, 'lake');
  assert.equal(withdrawals.withdrawLayer('lake').layerId, 'lake');
  assert.equal(withdrawals.withdrawLayer('unknown'), null);
  assert.equal(withdrawals.hasLayer('lake'), true);
  assert.equal(withdrawals.hasJob(plan.jobs[1]), true);
  assert.equal(withdrawals.size, 1);
  assert.equal(withdrawals.allWithdrawn, false);
  assert.deepEqual(withdrawals.remaining().map(job => job.layerId), ['ochre']);
  withdrawals.withdrawJob(plan.jobs[0].id);
  assert.equal(withdrawals.allWithdrawn, true);
});

test('assembly drops a pre-withdrawal violation and ignores late replies', () => {
  const desk = registerDesk();
  desk.move(0, -45); // ochre horizontal line climbs past the top trim margin
  const plan = planRun(desk.document, desk.revision, 'press', 1);
  const [ochre, lake] = plan.jobs;
  const assembly = new ProofAssembly(plan);

  const ochreReceipt = makeReceipt(desk, plan, ochre);
  assembly.accept(ochre, ochreReceipt);
  const acceptedPlate = assembly.plates.get(ochre.id);
  assert.ok(trimSides(acceptedPlate.bounds, plan).includes('top'));

  assembly.withdrawJob(ochre.id);
  assert.equal(assembly.plates.has(ochre.id), false);
  // The withdrawn plate's reply arriving after the click is discarded.
  assert.equal(assembly.accept(ochre, makeReceipt(desk, plan, ochre)), false);

  assembly.accept(lake, makeReceipt(desk, plan, lake));
  const proof = assembly.finish();
  assert.deepEqual(proof.plates.map(plate => plate.layerId), ['lake']);
  assert.deepEqual(proof.trim, []);
  assert.deepEqual(proof.withdrawnLayerIds, ['ochre']);
});

test('assembly finishes an all-withdrawn run as an empty proof', () => {
  const plan = planRun(registerSheet(), 1, 'press', 1);
  const assembly = new ProofAssembly(plan);
  for (const job of plan.jobs) assembly.withdrawJob(job.id);
  const proof = assembly.finish();
  assert.equal(proof.plates.length, 0);
  assert.equal(proof.trim.length, 0);
  assert.deepEqual(proof.withdrawnLayerIds, ['ochre', 'lake']);
});

test('pool withdraws a queued job before encoding or dispatch', async () => {
  const desk = registerDesk();
  const plan = planRun(desk.document, desk.revision, 'press', 1);
  const endpoint = new ManualStation();
  const pool = new StationPool(1, () => endpoint);
  const [a, b] = plan.jobs;
  const aDone = pool.submit(a, () => encodePlate(desk.document.layers[a.order]), new AbortController().signal, () => {});
  const bDone = pool.submit(b, () => {
    throw new Error('Queued withdrawn work must not be encoded');
  }, new AbortController().signal, () => {});
  await waitFor(() => endpoint.workForJob(a.id));

  assert.equal(pool.withdrawJob(b), 'queued');
  await assert.rejects(bDone, { name: 'PlateWithdrawn' });
  assert.deepEqual(pool.status().queued, []);
  assert.equal(endpoint.workForJob(b.id), null);
  assert.deepEqual(endpoint.messages.map(message => message.kind), ['work']);

  endpoint.deliverDone(endpoint.workForJob(a.id));
  await assert.doesNotReject(aDone);
  pool.close();
  assert.equal(endpoint.closed, true);
});

test('pool asks an active withdrawn station to stop and keeps the run signal alive', async () => {
  const desk = registerDesk();
  const plan = planRun(desk.document, desk.revision, 'press', 1);
  const { pool, stations } = manualPool(2);
  const signal = new AbortController().signal;
  const [ochre, lake] = plan.jobs;
  const ochreDone = pool.submit(ochre, () => encodePlate(desk.document.layers[0]), signal, () => {});
  const lakeDone = pool.submit(lake, () => encodePlate(desk.document.layers[1]), signal, () => {});
  await waitFor(() => stations[0].workForJob(ochre.id) && stations[1].workForJob(lake.id));

  assert.equal(pool.withdrawJob(lake), 'active');
  assert.ok(stations[1].stopForJob(lake.id));
  assert.equal(signal.aborted, false);

  // The withdrawn station answers late with a done receipt; the pool still
  // settles its promise (the runner decides to discard it).
  stations[1].deliverDone(stations[1].workForJob(lake.id));
  const receipt = await lakeDone;
  assert.equal(receipt.layerId, 'lake');

  stations[0].deliverDone(stations[0].workForJob(ochre.id));
  await ochreDone;
  pool.close();
});

test('executePlan drops withdrawn jobs and delivers only the survivors', async t => {
  const desk = new DrawingDesk(rosetteSheet());
  const plan = planRun(desk.document, desk.revision, 'press', 1);
  const rig = manualPool(1);
  const { pool, stations } = rig;
  const withdrawals = new PlateWithdrawals(plan.jobs);
  const assembly = new ProofAssembly(plan);
  const signal = new AbortController().signal;
  const run = executePlan({
    document: desk.document, plan, pool, mode: 'worker', signal, withdrawals,
    onProgress() {},
    onReceipt(job, receipt) { assembly.accept(job, receipt); },
  });
  await waitFor(() => stations[0]?.workForJob(plan.jobs[0].id));

  // The session coordinator wires the same withdrawal into all three seams.
  const queued = plan.jobs[1];
  withdrawals.withdrawJob(queued.id);
  assembly.withdrawJob(queued.id);
  pool.withdrawJob(queued);

  for (const job of plan.jobs) {
    if (withdrawals.hasJob(job)) continue;
    await waitFor(() => stations.some(s => s.workForJob(job.id)));
    const active = stations.find(s => s.workForJob(job.id));
    active.deliverDone(active.workForJob(job.id));
    await tick(2);
  }
  await run;
  const proof = assembly.finish();
  assert.deepEqual(proof.plates.map(p => p.layerId),
    plan.jobs.filter(job => !withdrawals.hasJob(job)).map(job => job.layerId));
  assert.deepEqual(proof.plates.map(p => p.layerId), ['ochre', 'moss', 'carbon']);
  pool.close();
});

test('session keeps a queued withdrawal and invoices the remaining plates from this run', async t => {
  const rig = manualPool(1);
  const session = sessionWithPool(rig.pool);
  t.after(() => session.dispose());
  const { pool, stations } = rig;
  // The session starts on the four-plate wrapping sample at press grade.
  assert.equal(session.desk.document.layers.length, 4);

  const running = session.run('worker');
  const jobs = session.active.plan.jobs;
  await waitFor(() => stations[0]?.workForJob(jobs[0].id));
  const station = stations[0];

  // moss is third in plan order and still queued behind ochre on one station.
  const withdrawnLayer = 'moss';
  const withdrawnJob = jobs.find(job => job.layerId === withdrawnLayer);
  session.desk.select(withdrawnLayer);
  session.desk.toggle();

  assert.equal(session.active.withdrawals.hasLayer(withdrawnLayer), true);
  assert.equal(station.workForJob(withdrawnJob.id), null);
  assert.deepEqual(pool.status().queued, [jobs[1].id, jobs[3].id]);
  assert.match(session.lastMessage, /Withdrew/);

  const deliverNext = async () => {
    const work = station.messages.filter(m => m.kind === 'work').at(-1);
    station.deliverDone(work);
    await tick(2);
  };
  station.deliverDone(station.workForJob(jobs[0].id));
  await tick(2);
  await waitFor(() => station.workForJob(jobs[1].id));
  await deliverNext(); // lake
  await waitFor(() => station.workForJob(jobs[3].id));
  await deliverNext(); // carbon (moss never dispatched)

  const proof = await running;
  assert.deepEqual(proof.plates.map(p => p.layerId), ['ochre', 'lake', 'carbon']);
  assert.deepEqual(proof.withdrawnLayerIds, ['moss']);
  assert.equal(proof.revision, session.desk.revision);
  assert.equal(session.proof, proof);
  assert.match(session.lastMessage, /1 plate withdrawn/);

  const gate = session.decision();
  assert.equal(gate.ok, true, gate.reason);
  const entry = session.release();
  assert.deepEqual(entry.program.byPlate.map(item => item.plate), ['ochre', 'lake', 'carbon']);
  const file = contourFile(entry);
  assert.deepEqual([...new Set(file.cuts.map(cut => cut.plate))], ['ochre', 'lake', 'carbon']);
  assert.equal(file.cuts.filter(cut => cut.plate === 'moss').length, 0);
  session.dispose();
});

test('session: a trim violation received before withdrawal no longer blocks the survivors', async t => {
  const { pool, stations } = manualPool(2);
  const session = sessionWithPool(pool);
  t.after(() => session.dispose());
  session.sample('register');
  session.desk.select('ochre');
  session.desk.move(0, -45); // ochre crosses the top trim boundary

  const running = session.run('worker');
  const [ochreJob, lakeJob] = session.active.plan.jobs;
  await waitFor(() => stations[0].workForJob(ochreJob.id) && stations[1].workForJob(lakeJob.id));

  // The violating ochre result lands first and is accepted by the assembly.
  stations[0].deliverDone(stations[0].workForJob(ochreJob.id));
  await tick(2);
  const accepted = session.active.assembly.plates.get(ochreJob.id);
  assert.ok(trimSides(accepted.bounds, session.active.plan).includes('top'));

  // Withdraw ochre after its out-of-line result was already received.
  session.desk.select('ochre');
  session.desk.toggle();
  assert.equal(session.active.assembly.plates.has(ochreJob.id), false);

  stations[1].deliverDone(stations[1].workForJob(lakeJob.id));
  await tick(2);
  const proof = await running;

  assert.deepEqual(proof.plates.map(p => p.layerId), ['lake']);
  assert.deepEqual(proof.trim, []);
  const gate = session.decision();
  assert.equal(gate.ok, true, gate.reason);
  const entry = session.release();
  assert.deepEqual(contourFile(entry).cuts.map(cut => cut.plate), ['lake']);
  assert.deepEqual(contourFile(entry).cuts.map(cut => cut.stroke), ['upright']);
  session.dispose();
});

test('session: a started plate whose reply arrives after withdrawal is excluded from the ticket', async t => {
  const { pool, stations } = manualPool(2);
  const session = sessionWithPool(pool);
  t.after(() => session.dispose());
  session.sample('register');

  const running = session.run('worker');
  const [ochreJob, lakeJob] = session.active.plan.jobs;
  await waitFor(() => stations[0].workForJob(ochreJob.id) && stations[1].workForJob(lakeJob.id));

  // Withdraw lake while its station is already tracing.
  session.desk.select('lake');
  session.desk.toggle();
  assert.ok(stations[1].stopForJob(lakeJob.id));

  // Ochre completes normally.
  stations[0].deliverDone(stations[0].workForJob(ochreJob.id));
  await tick(2);
  // The withdrawn lake answers late (done, not cancelled).
  stations[1].deliverDone(stations[1].workForJob(lakeJob.id));
  await tick(2);

  const proof = await running;
  assert.deepEqual(proof.plates.map(p => p.layerId), ['ochre']);
  assert.ok(!session.active);
  const gate = session.decision();
  assert.equal(gate.ok, true, gate.reason);
  const entry = session.release();
  assert.deepEqual(contourFile(entry).cuts.map(cut => cut.stroke), ['horizontal']);
  session.dispose();
});

test('session: withdrawing every plate completes the run but never opens a ticket', async t => {
  const { pool, stations } = manualPool(2);
  const session = sessionWithPool(pool);
  t.after(() => session.dispose());
  session.sample('register');

  const running = session.run('worker');
  const [ochreJob, lakeJob] = session.active.plan.jobs;
  await waitFor(() => stations[0].workForJob(ochreJob.id) && stations[1].workForJob(lakeJob.id));

  session.desk.select('ochre');
  session.desk.toggle();
  session.desk.select('lake');
  session.desk.toggle();
  assert.equal(session.active.withdrawals.allWithdrawn, true);

  // Real stations honour the stop and reply cancelled.
  stations[0].deliverCancelled(stations[0].workForJob(ochreJob.id));
  stations[1].deliverCancelled(stations[1].workForJob(lakeJob.id));

  const proof = await running;
  assert.equal(proof.plates.length, 0);
  assert.equal(session.proof, proof);
  assert.equal(session.active, null);
  assert.match(session.lastMessage, /All plates withdrawn/);

  const gate = session.decision();
  assert.equal(gate.ok, false);
  assert.match(gate.reason, /at least one plate/);
  assert.throws(() => session.release(), /at least one plate/);
  assert.equal(session.queue.entries.length, 0);

  // The module-level gate agrees for an empty visible stack.
  const desk = session.desk;
  assert.equal(releaseDecision(proof, desk, 'press').ok, false);
  session.dispose();
});

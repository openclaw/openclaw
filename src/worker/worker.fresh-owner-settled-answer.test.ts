import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, writeSync } from "node:fs";
import path from "node:path";
import { it } from "vitest";
import type { WorkerInferenceStartParams } from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import {
  reviewFreshWorkerAnswerFiles,
  type WorkerAnswerArmFiles,
} from "../../scripts/qa/fresh-worker-answer/verify.mjs";
import { createDeferred } from "../../test/helpers/promise.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import type {
  WorkerConnectionIdentity,
  WorkerInferenceExecutor,
} from "../gateway/worker-environments/connection-identity.js";
import { getWorkerInferenceSessionControl } from "../gateway/worker-environments/inference-control-internal.js";
import { projectWorkerSessionTurnClaim } from "../gateway/worker-environments/placement-record.js";
import {
  ComposedGatewayHarness,
  ENVIRONMENT_ID,
  SESSION_ID,
  doneOutcome,
  type WorkerClients,
} from "./worker-fault-injection.test-support.js";
import { runWorkerDescriptor } from "./worker.runtime.js";

const pin = "e033ae5c1b813ddfb172e321def784129d4bc927";
const plan = {
  schema: "FWA02/1",
  pin,
  session: "fault-session",
  env: "fault-environment",
  A: { run: "fault-run", turn: "settled-A-turn", answer: "FWA02 answer A" },
  B: { run: "fresh-answer-B", turn: "fault-turn:1", answer: "FWA02 answer B" },
  bDescriptorTurn: "fault-turn",
};
const planHash = "9bf0fb0db3551a5a066fd740f9da76d94992a110a3537c6e916e5294d41baa94";
const ROW =
  "SELECT state, terminal_json FROM worker_inference_turns WHERE session_id = ? AND run_epoch = ? AND run_id = ? AND turn_id = ?";
const ABSENT =
  "SELECT run_epoch, turn_id FROM worker_inference_turns WHERE session_id = ? AND run_id = ?";
const BRANCH = "SessionManager.openAsync(target).getBranch()";
const modelRef = { provider: "fake", model: "fault-model" } as const;
const credential = ["worker", "fresh", "fixture"].join("-");
type Arm = "control" | "replacement";
type Stage = "A" | "B";
type Fields = Record<string, unknown>;
type Event = { n: number; tag: string; src: string; v: Fields };
type Key = [string, number, string, string];
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const record = (x: unknown): x is Fields => x !== null && typeof x === "object";
function observation(ok: unknown, label: string): asserts ok {
  if (!ok) throw new Error("INCONCLUSIVE: " + label);
}
function key(
  r: Pick<WorkerInferenceStartParams, "sessionId" | "runEpoch" | "runId" | "turnId">,
): Key {
  return [r.sessionId, r.runEpoch, r.runId, r.turnId];
}
function actualIdentity(i: WorkerConnectionIdentity) {
  const c = i.turnClaim;
  observation(c && c.owner.kind === "worker", "unbound worker identity");
  assert.equal(c.sessionId, i.sessionId);
  assert.equal(c.owner.environmentId, i.environmentId);
  assert.equal(c.owner.ownerEpoch, i.ownerEpoch);
  assert.equal(c.runId, i.runId);
  return [i.sessionId, i.environmentId, i.ownerEpoch, i.runId, c.claimId, c.placementGeneration];
}
function exactText(m: unknown, text: string) {
  if (!record(m) || m.role !== "assistant" || !Array.isArray(m.content)) return false;
  const part: unknown = m.content[0];
  return m.content.length === 1 && record(part) && part.type === "text" && part.text === text;
}
function occurrences(m: unknown, text: string) {
  if (!record(m) || m.role !== "assistant" || !Array.isArray(m.content)) return 0;
  return m.content.reduce<number>(
    (n, part: unknown) =>
      n +
      (record(part) && part.type === "text" && typeof part.text === "string"
        ? part.text.split(text).length - 1
        : 0),
    0,
  );
}
function checkSuccess(value: unknown, answer: string) {
  assert.ok(record(value) && value.type === "done" && record(value.message));
  assert.equal(value.message.stopReason, "stop");
  assert.ok(exactText(value.message, answer));
}
function terminal(rows: Fields[], answer: string) {
  assert.equal(rows.length, 1, "completed exact-key SELECT must return one row");
  const row = rows[0]!;
  assert.equal(row.state, "terminal");
  assert.equal(typeof row.terminal_json, "string");
  const raw = row.terminal_json as string;
  checkSuccess(JSON.parse(raw), answer);
  return raw;
}
function errorText(e: unknown) {
  // Only emit fixture diagnostics; never dump an error containing a request or credential.
  if (e instanceof Error && e.message.startsWith("INCONCLUSIVE: ")) return e.message;
  return e instanceof Error ? e.name : "non-Error rejection";
}
async function until<T>(deadline: number, phase: string, p: Promise<T>) {
  const left = deadline - performance.now();
  observation(left > 0, "deadline at " + phase);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("INCONCLUSIVE: deadline at " + phase)), left);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
function publish(arm: Arm, name: string, bytes: string) {
  // Plain reporter output is retained by the outer wrapper; no new mount/network.
  const b64 = Buffer.from(bytes).toString("base64"),
    sha = hash(bytes);
  const total = Math.ceil(b64.length / 1000);
  for (let i = 0; i < total; i++) {
    const line = JSON.stringify({
      arm,
      name,
      sha,
      part: i + 1,
      total,
      data: b64.slice(1000 * i, 1000 * (i + 1)),
    });
    writeSync(1, "FWA02-EXPORT " + line + "\n");
  }
}

async function armRun(arm: Arm, roots: Set<string>): Promise<WorkerAnswerArmFiles> {
  const deadline = performance.now() + 120_000;
  const root = mkdtempSync("/tmp/oc-fwa02-");
  assert.ok(!roots.has(root), "each arm requires an independent root");
  roots.add(root);
  const previous = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  const events: Event[] = [],
    side: Event[] = [],
    afterFreeze: string[] = [];
  const refs = new WeakMap<object, string>();
  let serial = 0,
    phase = "create",
    frozen = false,
    physical = 0;
  const objectId = (ref: object, kind: string) => {
    let id = refs.get(ref);
    if (!id) {
      id = kind + "/" + ++serial;
      refs.set(ref, id);
    }
    return id;
  };
  const op = (kind: string) => kind + "/" + ++serial;
  const append = (dst: Event[], tag: string, src: string, v: Fields) => {
    dst.push({ n: dst.length + 1, tag, src, v: structuredClone(v) });
  };
  const journal = (tag: string, src: string, v: Fields, extra = false) => {
    if (frozen) {
      afterFreeze.push(tag);
      return;
    }
    append(extra ? side : events, tag, src, v);
  };
  const gate = createDeferred<void>(),
    entered = createDeferred<void>();
  const ac = new AbortController();
  let h: ComposedGatewayHarness | undefined, a: WorkerClients | undefined;
  let aStopped: Promise<void> | undefined,
    descriptorDone = false,
    descriptorStarted = false;
  let caught: unknown,
    cleanupError: unknown,
    failed = false,
    cleanupFailed = false;
  const owned: Array<{ name: string; promise: Promise<unknown> }> = [];
  const own = <T>(name: string, p: Promise<T>) => {
    void p.catch(() => {});
    owned.push({ name, promise: p });
    return p;
  };
  const step = async <T>(name: string, f: () => Promise<T>) => {
    phase = name;
    observation(performance.now() < deadline, "deadline before " + name);
    return await until(deadline, name, own(name, f()));
  };
  const stopA = () => {
    if (!a) return Promise.resolve();
    if (!aStopped) {
      a.inference.dispose();
      a.live.dispose();
      aStopped = own("A.connection.stop", a.connection.stop());
    }
    return aStopped;
  };
  let armFiles: WorkerAnswerArmFiles | undefined;
  try {
    const t = await step("create", async () => (h = await ComposedGatewayHarness.create(root)));
    await step("start", () => t.start("unix"));
    const original = t.serviceValue;
    await step("original.ready", () => original.ready());
    const sess = t.sessionTarget.sessionId;
    const env = t.store.get(ENVIRONMENT_ID)?.environmentId;
    assert.equal(sess, plan.session);
    assert.equal(env, plan.env);
    const target = () => path.resolve(t.sessionTarget.storePath) + "#" + t.sessionTarget.sessionId;
    const services = () => t.abandonedServices.map((s) => objectId(s, "service"));
    const storage = () => ({
      db: objectId(t.database.db, "sqlite"),
      statePath: path.resolve(t.database.path),
    });
    const opening = storage();
    observation(
      opening.statePath.startsWith(root + path.sep) &&
        path.resolve(t.sessionTarget.storePath).startsWith(root + path.sep) &&
        t.sessionTarget.env.OPENCLAW_STATE_DIR === path.join(root, "state"),
      "private store binding",
    );
    journal("open", "fixture", {
      root,
      service: objectId(original, "service"),
      ...opening,
      target: target(),
      session: sess,
      env,
      abandoned: services(),
    });
    assert.deepEqual(services(), []);
    const expectedIdentities: Partial<Record<Stage, ReturnType<typeof actualIdentity>>> = {};
    const placement = (stage: Stage) => {
      const row = t.placementStore.get(SESSION_ID);
      observation(row?.state === "active", "active placement " + stage);
      const c = projectWorkerSessionTurnClaim(row);
      observation(c && c.owner.kind === "worker", "worker claim " + stage);
      const v = {
        session: c.sessionId,
        env: c.owner.environmentId,
        epoch: c.owner.ownerEpoch,
        run: c.runId,
        id: c.claimId,
        generation: c.placementGeneration,
        state: row.state,
        owner: c.owner.kind,
      };
      journal("placement." + stage, "placement.get", v);
      assert.equal(v.run, plan[stage].run);
      assert.equal(v.session, sess);
      assert.equal(v.env, env);
      expectedIdentities[stage] = [v.session, v.env, v.epoch, v.run, v.id, v.generation];
      return { v, row };
    };
    const calls: Record<Stage, number> = { A: 0, B: 0 };
    const keys: Partial<Record<Stage, Key>> = {};
    let aOp: string | undefined;
    const executor =
      (stage: Stage, service: typeof original, from: number): WorkerInferenceExecutor =>
      async ({ identity, request }) => {
        const ordinal = ++physical,
          attempt = ++calls[stage],
          invocation = op("exec");
        const observedKey = key(request);
        journal("enter." + stage, "executor", {
          op: invocation,
          key: observedKey,
          identity: actualIdentity(identity),
          service: objectId(service, "service"),
          ordinal,
          ...(stage === "A" ? { gate: objectId(gate, "gate") } : {}),
        });
        assert.ok(
          !frozen && attempt === 1 && ordinal === (stage === "A" ? 1 : 2),
          "unexpected physical entry",
        );
        assert.equal(service, t.serviceValue);
        const window = t.admissions.slice(from);
        observation(window.length === 1, "ambiguous admission window " + stage);
        const handshake = window[0]!;
        journal("admission." + stage, "harness.admissions", {
          identity: actualIdentity(handshake),
          service: objectId(service, "service"),
          index: from,
          connectionCount: t.connectionCount,
        });
        assert.deepEqual(actualIdentity(handshake), actualIdentity(identity));
        assert.deepEqual(actualIdentity(identity), expectedIdentities[stage]);
        assert.deepEqual(observedKey, [
          sess,
          identity.ownerEpoch,
          plan[stage].run,
          plan[stage].turn,
        ]);
        keys[stage] = observedKey;
        if (stage === "A") {
          aOp = invocation;
          entered.resolve();
          await gate.promise;
        }
        const outcome = doneOutcome(plan[stage].answer);
        journal("return." + stage, "executor", { op: invocation, outcome });
        return outcome;
      };
    const sql = (tag: string, query: string, args: (string | number)[], extra = false) => {
      phase = tag;
      const store = t.database,
        scope = path.resolve(store.path);
      const id = op("sql"),
        binding = { id, query, args: [...args], scope };
      journal(tag + ".begin", "reader.invoke", binding, extra);
      try {
        const rows = store.db.prepare(query).all(...args);
        journal(tag + ".end", "sqlite.all", { ...binding, status: "fulfilled", rows }, extra);
        return rows;
      } catch (e) {
        journal(
          tag + ".end",
          "sqlite.all",
          { ...binding, status: "rejected", error: errorText(e) },
          extra,
        );
        throw e;
      }
    };
    const branch = async (tag: string) => {
      const acquisition = t.sessionTarget,
        scope = target();
      const binding = { id: op("branch"), query: BRANCH, args: [acquisition.sessionId], scope };
      journal(tag + ".begin", "reader.invoke", binding);
      try {
        const manager = await step(tag, () => SessionManager.openAsync(acquisition));
        const entries = manager.getBranch().map((entry) => ({
          id: entry.id,
          parentId: entry.parentId,
          ...("message" in entry ? { message: entry.message } : {}),
        }));
        const leaf = manager.getLeafId();
        journal(tag + ".end", "SessionManager.getBranch", {
          ...binding,
          status: "fulfilled",
          manager: objectId(manager, "manager"),
          branch: entries,
          leaf,
        });
        assert.equal(entries.at(-1)?.id ?? null, leaf);
        return { entries, leaf, manager };
      } catch (e) {
        journal(tag + ".error", "reader.failure", { ...binding, error: errorText(e) }, true);
        throw e;
      }
    };
    const aFrom = t.admissions.length;
    const client = await step(
      "A.clients",
      async () =>
        (a = await t.createClients({
          executeInference: executor("A", original, aFrom),
          modelRef,
        })),
    );
    const A = placement("A").v;
    await step("A.admit", () => client.start());
    const request: WorkerInferenceStartParams = {
      sessionId: A.session,
      runEpoch: A.epoch,
      runId: A.run,
      turnId: plan.A.turn,
      modelRef,
      context: { messages: [] },
      options: {},
    };
    const caller = own("A.caller", client.inference.start(request));
    await step("A.physical-entry", () =>
      Promise.race([
        entered.promise,
        caller.then(() => {
          throw new Error("INCONCLUSIVE: A caller finished before capture");
        }),
      ]),
    );
    phase = "A.capture";
    const cap = getWorkerInferenceSessionControl(original)?.captureSessionCancellation(
      A.session,
      A.run,
    );
    observation(cap, "no original A physical handle");
    const promise = own("original physical A", cap.settled);
    const binding = {
      capture: objectId(cap, "capture"),
      promise: objectId(promise, "promise"),
      service: objectId(original, "service"),
    };
    journal("capture.A", "captureSessionCancellation", {
      ...binding,
      executing: cap.executing,
      runIds: cap.runIds,
      session: A.session,
    });
    observation(
      cap.executing && cap.runIds.length === 1 && cap.runIds[0] === A.run && aOp,
      "unqualified original A handle",
    );
    journal("release.A", "fixture", { op: aOp, gate: objectId(gate, "gate") });
    gate.resolve();
    journal("await.A", "captured.settled", binding);
    await step("A.join", () =>
      promise.then(
        () => {
          journal("joined.A", "captured.settled", { ...binding, status: "fulfilled" });
        },
        (e: unknown) => {
          journal("joined.A", "captured.settled", {
            ...binding,
            status: "rejected",
            error: errorText(e),
          });
          throw new Error("INCONCLUSIVE: original A join rejected", { cause: e });
        },
      ),
    );
    checkSuccess(await step("A.caller", () => caller), plan.A.answer);
    observation(keys.A, "missing A executor key");
    const aRows = sql("A.terminal", ROW, keys.A);
    let aRaw: string;
    try {
      aRaw = terminal(aRows, plan.A.answer);
    } catch (e) {
      throw new Error("INCONCLUSIVE: A successful terminal not established before handoff", {
        cause: e,
      });
    }
    await step("A.stop-after-success", stopA);
    phase = "transition";
    observation(performance.now() < deadline, "deadline before transition");
    const prior = t.serviceValue,
      db = t.database,
      oldDb = storage(),
      list = services(),
      tx = op("transition");
    assert.equal(prior, original);
    assert.deepEqual(oldDb, opening);
    assert.deepEqual(list, []);
    journal("transition.begin", "fixture.services", {
      op: tx,
      service: objectId(prior, "service"),
      db: oldDb.db,
      abandoned: list,
    });
    if (arm === "replacement") t.hardRestart();
    const now = t.serviceValue,
      current = storage(),
      abandoned = services();
    journal("transition", "fixture.services", {
      op: tx,
      old: objectId(prior, "service"),
      now: objectId(now, "service"),
      dbBefore: oldDb.db,
      dbAfter: current.db,
      statePathBefore: oldDb.statePath,
      statePathAfter: current.statePath,
      abandonedBefore: list,
      abandonedAfter: abandoned,
      method: arm === "replacement" ? "hardRestart" : "none",
    });
    assert.equal(t.database, db);
    assert.deepEqual(current, opening);
    assert.equal(now === prior, arm === "control");
    assert.deepEqual(abandoned, arm === "control" ? [] : [objectId(original, "service")]);
    await step("current.ready", () => now.ready());
    journal("ready.B", "service.ready", { service: objectId(now, "service"), status: "fulfilled" });
    assert.equal(terminal(sql("A.afterReady", ROW, keys.A, true), plan.A.answer), aRaw);
    const route = {
      op: op("reclaim"),
      oldClaim: A.id,
      run: plan.B.run,
      method: "reclaimWithCredential",
    };
    journal("claim-route.begin", "placement-helper", route);
    const freshEpoch = await step("manual reclaim", () =>
      t.reclaimWithCredential(credential, plan.B.run),
    );
    journal("claim-route.B", "placement-helper", {
      ...route,
      status: "fulfilled",
      epoch: freshEpoch,
    });
    const { v: B, row: p } = placement("B");
    assert.ok(B.epoch > A.epoch && freshEpoch === B.epoch && B.id !== A.id);
    assert.deepEqual(sql("B.absent", ABSENT, [B.session, B.run]), []);
    const before = await branch("B.beforeBranch");
    assert.equal(
      before.entries.reduce((n, e) => n + occurrences(e.message, plan.B.answer), 0),
      0,
    );
    const bFrom = t.admissions.length;
    const descriptor = await step("B.descriptor", () =>
      t.createDescriptor({
        admissionProof: credential,
        runId: B.run,
        epoch: B.epoch,
        baseLeafId: before.leaf,
        initialSeq: (p.lastTranscriptAckCursor ?? 0) + 1,
        initialAckedSeq: p.lastLiveEventAckCursor ?? 0,
        executeInference: executor("B", now, bFrom),
        modelRef,
      }),
    );
    const bind = t.placementStore.get(SESSION_ID),
      claim = bind && projectWorkerSessionTurnClaim(bind);
    observation(claim && claim.claimId === B.id, "descriptor placement");
    assert.equal(descriptor.assignment.operationalRunInstance?.runId, claim.runId);
    assert.equal(descriptor.assignment.runId, B.run);
    assert.equal(descriptor.admission.ownerEpoch, B.epoch);
    assert.equal(descriptor.admission.sessionId, B.session);
    assert.equal(descriptor.admission.environmentId, B.env);
    assert.equal(descriptor.assignment.turnId, plan.bDescriptorTurn);
    const bOp = op("descriptor");
    const returned = await step("B.descriptor.run", () => {
      journal("descriptor.B", "runWorkerDescriptor.call", {
        op: bOp,
        claim: claim.claimId,
        session: descriptor.admission.sessionId,
        env: descriptor.admission.environmentId,
        run: descriptor.assignment.runId,
        epoch: descriptor.admission.ownerEpoch,
        turn: descriptor.assignment.turnId,
        service: objectId(now, "service"),
        instance: descriptor.assignment.operationalRunInstance?.instanceId,
      });
      descriptorStarted = true;
      return runWorkerDescriptor(descriptor, { signal: ac.signal }).finally(() => {
        descriptorDone = true;
      });
    });
    journal("completed.B", "runWorkerDescriptor.return", {
      op: bOp,
      status: returned.status,
      leaf: "transcriptLeafId" in returned ? returned.transcriptLeafId : null,
    });
    assert.equal(returned.status, "completed");
    observation(returned.status === "completed" && keys.B, "missing B identity or result");
    terminal(sql("B.terminal", ROW, keys.B), plan.B.answer);
    const after = await branch("B.afterBranch");
    assert.notEqual(before.manager, after.manager);
    const answers = after.entries.filter((e) => exactText(e.message, plan.B.answer));
    assert.equal(
      after.entries.reduce((n, e) => n + occurrences(e.message, plan.B.answer), 0),
      1,
    );
    assert.equal(answers.length, 1);
    assert.ok(!before.entries.some((e) => e.id === answers[0]?.id));
    assert.equal(after.leaf, returned.transcriptLeafId);
    const wires = t.requestParams("worker.inference.start").map((raw) => {
      observation(
        record(raw) &&
          typeof raw.sessionId === "string" &&
          typeof raw.runId === "string" &&
          typeof raw.turnId === "string" &&
          typeof raw.runEpoch === "number",
        "invalid captured wire key",
      );
      return [raw.sessionId, raw.runEpoch, raw.runId, raw.turnId];
    });
    journal("wire", "harness.requests", { keys: wires });
    assert.deepEqual(
      new Set(wires.map((k) => JSON.stringify(k))),
      new Set([keys.A, keys.B].map((k) => JSON.stringify(k))),
    );
    assert.deepEqual(calls, { A: 1, B: 1 });
    assert.equal(physical, 2);
    assert.ok(performance.now() <= deadline, "observation deadline exceeded");
  } catch (e) {
    failed = true;
    caught = e;
  } finally {
    const cleanBy = performance.now() + 30_000,
      lastPhase = phase;
    frozen = true;
    const frozenBytes = JSON.stringify({
      phase: lastPhase,
      status: failed ? "incomplete-or-contradictory" : "observed",
      error: failed ? errorText(caught) : null,
      events,
      side,
    });
    append(events, "teardown.begin", "fixture", { lastPhase, frozenSha256: hash(frozenBytes) });
    const cleanupLog: Fields[] = [];
    let stopFailed = false;
    try {
      gate.resolve();
      if (descriptorStarted && !descriptorDone) ac.abort(new Error("fixture cleanup"));
      if (a) {
        try {
          await until(cleanBy, "stop A", stopA());
        } catch (e) {
          stopFailed = true;
          cleanupLog.push({
            name: "A.stop",
            status: "rejected-or-incomplete",
            error: errorText(e),
          });
        }
      }
      // Track original promises, not timeout wrappers. Never delete below pending work.
      const joined = await until(
        cleanBy,
        "join arm operations",
        Promise.allSettled(owned.map((o) => o.promise)),
      );
      cleanupLog.push(
        ...joined.map((v, i) => ({
          name: owned[i]!.name,
          status: v.status,
          ...(v.status === "rejected" ? { error: errorText(v.reason) } : {}),
        })),
      );
      if (a && !aStopped) {
        try {
          await until(cleanBy, "late A stop", stopA());
        } catch (e) {
          stopFailed = true;
          cleanupLog.push({
            name: "A.stop-after-acquire",
            status: "rejected-or-incomplete",
            error: errorText(e),
          });
        }
      }
      observation(h, "harness creation did not yield an owned handle");
      observation(performance.now() < cleanBy, "cleanup budget before harness.close");
      await until(cleanBy, "harness.close", h.close());
      observation(afterFreeze.length === 0, "late observations after freeze");
      // close() is the owner of root removal. ENOENT alone confirms absence.
      try {
        lstatSync(root);
        throw new Error("INCONCLUSIVE: closed fixture root remains");
      } catch (e) {
        if (!record(e) || e.code !== "ENOENT") throw e;
      }
      observation(
        !stopFailed && performance.now() < cleanBy,
        "cleanup did not complete within its budget",
      );
      append(events, "teardown.end", "harness.close", { status: "fulfilled", root });
    } catch (e) {
      cleanupFailed = true;
      cleanupError = e;
      append(events, "teardown.end", "harness.close", {
        status: "unconfirmed",
        root,
        error: errorText(e),
      });
    } finally {
      if (previous === undefined) delete process.env.OPENCLAW_STATE_DIR;
      else process.env.OPENCLAW_STATE_DIR = previous;
      armFiles = {
        frozen: frozenBytes,
        export: JSON.stringify({
          schema: plan.schema,
          pin,
          planHash,
          arm,
          kind: "observed",
          root,
          events,
        }),
        cleanup: JSON.stringify({ root, afterFreeze, cleanupLog, confirmed: !cleanupFailed }),
      };
      for (const name of ["frozen", "export", "cleanup"] as const) {
        publish(arm, name, armFiles[name]);
      }
    }
  }
  if (cleanupFailed)
    throw new AggregateError(
      failed ? [caught, cleanupError] : [cleanupError],
      "INCONCLUSIVE: teardown unconfirmed",
    );
  if (failed) throw caught;
  observation(armFiles, "missing original arm files");
  return armFiles;
}

it("observes a fresh owner's durable answer only after the original execution settled", async () => {
  assert.equal(process.platform, "linux");
  assert.notEqual(process.getuid?.(), 0);
  assert.equal(hash(JSON.stringify(plan, null, 2) + "\n"), planHash);
  const roots = new Set<string>();
  const control = await armRun("control", roots);
  const replacement = await armRun("replacement", roots);
  const review = reviewFreshWorkerAnswerFiles(control, replacement);
  assert.equal(review.status, "CONSISTENT_EXPORT_ONLY", review.reason ?? review.status);
}, 305_000);

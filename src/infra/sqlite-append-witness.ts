import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import { isProxy } from "node:util/types";
import { getEnvironmentData, isMainThread, threadId } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

// Internal QA bootstrap contract. No environment variable or on-disk observer configuration.
export const SR01_KEY = "openclaw.qa.sr01-writer.v1";
export const SR01_SLOTS = 128;
export const SR01_STRIDE = 2048;
export const SR01_HEADER = 4 + SR01_SLOTS;
export type SR01Plan = Readonly<{
  attempt: string;
  session: string;
  call: string;
  account: string;
  room: string;
  nonce: string;
  mainFile: string;
  controlAnswerDigest?: string;
}>;
export type SR01Bus = { plan: SR01Plan; data: SharedArrayBuffer };
export type SR01Facts = Record<string, string | number>;
type ReturnFacts = {
  session: string;
  run: string;
  call: string;
  receiver: string;
  returnDigest: string;
  toolReturnRef: string;
};
type Captured = ReturnFacts & { source: Source; expectedAppendDigest: string };
type Binding = ReturnFacts & {
  event: string;
  command: string;
  appendDigest: string;
  wireSha256: string;
};
type Source = { bus: SR01Bus; source: string; readySlot?: number };
type Command = Source &
  Binding & {
    actor: number;
    request: number;
    requestedFile: string;
    db?: object;
    transaction?: string;
    attached?: boolean;
    row?: boolean;
  };
const local = resolveGlobalSingleton(Symbol.for("openclaw.qa.sr01.locals"), () => ({
  host: undefined as Source | undefined,
  active: undefined as Command | undefined,
  flight: undefined as Flight | undefined,
  returns: new WeakMap<object, Captured>(),
  chain: undefined as AsyncLocalStorage<Captured> | undefined,
}));
const token = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 128 && /^[A-Za-z0-9_:-]+$/u.test(v);
export function sr01CallId(v: unknown): v is string {
  if (typeof v !== "string" || v.length > 129) return false;
  const parts = v.split("|");
  return (
    (parts.length === 1 || parts.length === 2) &&
    /^call_[A-Za-z0-9_-]{1,59}$/u.test(parts[0]!) &&
    (parts.length === 1 || /^fc_[A-Za-z0-9_-]{1,61}$/u.test(parts[1]!))
  );
}
const uuid = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(v);
export function validSR01Bus(v: unknown): v is SR01Bus {
  if (
    !isRecord(v) ||
    !isRecord(v.plan) ||
    !(v.data instanceof SharedArrayBuffer) ||
    v.data.byteLength !== SR01_HEADER * 4 + SR01_SLOTS * SR01_STRIDE
  )
    return false;
  const p = v.plan;
  return (
    [p.attempt, p.session, p.account, p.room, p.nonce].every(token) &&
    sr01CallId(p.call) &&
    (p.controlAnswerDigest === undefined ||
      (typeof p.controlAnswerDigest === "string" &&
        /^[a-f0-9]{64}$/u.test(p.controlAnswerDigest))) &&
    typeof p.mainFile === "string" &&
    /^\d{1,20}:\d{1,20}$/u.test(p.mainFile)
  );
}
function meta(bus: SR01Bus) {
  return new Int32Array(bus.data, 0, SR01_HEADER);
}
function lost(bus: SR01Bus) {
  const m = meta(bus);
  Atomics.store(m, 1, 1);
  if ("lane" in bus.plan && bus.plan.lane === "healthy-answer") Atomics.notify(m, 3);
}
function safely<T>(bus: SR01Bus, fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    lost(bus);
    return undefined;
  }
}
// A slot is readable only after its separate length word is published.
function emit(s: Source, kind: string, facts: SR01Facts = {}): number | undefined {
  return safely(s.bus, () => {
    const m = meta(s.bus);
    const slot = Atomics.add(m, 0, 1);
    if (Atomics.load(m, 2) || slot < 0 || slot >= SR01_SLOTS) {
      lost(s.bus);
      return;
    }
    const body = Buffer.from(
      JSON.stringify({
        kind,
        attempt: s.bus.plan.attempt,
        source: s.source,
        seq: slot,
        monoNs: process.hrtime.bigint().toString(),
        ...facts,
      }),
    );
    if (body.length > SR01_STRIDE) {
      lost(s.bus);
      return;
    }
    new Uint8Array(s.bus.data, SR01_HEADER * 4 + slot * SR01_STRIDE, body.length).set(body);
    Atomics.store(m, 4 + slot, body.length);
    return slot;
  });
}
export function sr01Read(bus: SR01Bus, slot: number): Record<string, unknown> | undefined {
  if (!Number.isInteger(slot) || slot < 0 || slot >= SR01_SLOTS) return;
  const n = Atomics.load(meta(bus), 4 + slot);
  if (n < 1 || n > SR01_STRIDE) return;
  const value: unknown = JSON.parse(
    Buffer.from(new Uint8Array(bus.data, SR01_HEADER * 4 + slot * SR01_STRIDE, n)).toString(),
  );
  if (!isRecord(value) || value.seq !== slot || value.attempt !== bus.plan.attempt) return;
  return value;
}
function procStat(name: string) {
  const line = readFileSync(name, "utf8");
  const first = line.indexOf(" (");
  const last = line.lastIndexOf(") ");
  if (first < 1 || last < first) throw new Error("unavailable stat identity");
  const pid = Number(line.slice(0, first));
  const birth = line
    .slice(last + 2)
    .trim()
    .split(/\s+/u)[19];
  if (!Number.isSafeInteger(pid) || pid < 1 || !birth || !/^\d+$/u.test(birth))
    throw new Error("missing birth");
  return { pid, birth };
}
function ready(bus: SR01Bus, role: "gateway" | "shared-host" | "thread") {
  return safely(bus, () => {
    if (process.platform !== "linux") throw new Error("unsupported writer identity");
    const processStat = procStat("/proc/self/stat");
    const task = procStat("/proc/thread-self/stat");
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const pidNs = readlinkSync("/proc/thread-self/ns/pid");
    const mountNs = readlinkSync("/proc/thread-self/ns/mnt");
    if (
      !uuid(boot) ||
      processStat.pid !== process.pid ||
      !/^pid:\[\d+\]$/u.test(pidNs) ||
      !/^mnt:\[\d+\]$/u.test(mountNs)
    )
      throw new Error("missing namespace");
    const source = { bus, source: randomUUID() };
    const readySlot = emit(source, "ready", {
      role,
      boot,
      pidNs,
      mountNs,
      pid: process.pid,
      processBirth: processStat.birth,
      tid: task.pid,
      taskBirth: task.birth,
      nodeThreadId: threadId,
    });
    if (readySlot === undefined) return;
    return { ...source, readySlot };
  });
}
export function sr01SubscribeHost(bus: SR01Bus) {
  if (!validSR01Bus(bus) || local.host || answers.carrier)
    throw new Error("invalid or busy QA witness");
  const source = ready(bus, "gateway");
  if (!source) throw new Error("no local witness readiness");
  local.host = source;
  return () => {
    if (local.host === source) local.host = undefined;
  };
}
export function sr01WriterEndpoint(shared: boolean, offered?: unknown, existing?: Source) {
  if (isMainThread) return;
  try {
    const value: unknown = offered ?? getEnvironmentData(SR01_KEY);
    if ((validSR01Bus(value) || healthyBus(value)) && !Atomics.load(meta(value), 2)) {
      const host = sr01Read(value, 0);
      if (!host || host.kind !== "ready" || host.role !== "gateway" || !uuid(host.source)) return;
      if (existing && !Atomics.load(meta(existing.bus), 2)) {
        if (sr01Read(existing.bus, 0)?.source === host.source) return existing;
        lost(value);
        lost(existing.bus);
        return;
      }
      return ready(value, shared ? "shared-host" : "thread");
    }
  } catch {
    /* A missing writer-ready record is not evidence. */
  }
}
export function sr01HostEnabled() {
  return local.host !== undefined;
}
export function sr01Offer() {
  return local.host?.bus ?? answers.carrier;
}

function selected(plan: SR01Plan, msg: unknown) {
  if (
    !isRecord(msg) ||
    msg.role !== "toolResult" ||
    msg.isError !== false ||
    msg.toolName !== "message" ||
    msg.toolCallId !== plan.call
  )
    return;
  const out = isRecord(msg.details) ? msg.details.message : undefined;
  if (
    isRecord(out) &&
    uuid(out.id) &&
    out.direction === "outbound" &&
    out.accountId === plan.account &&
    out.text === plan.nonce &&
    isRecord(out.conversation) &&
    out.conversation.kind === "channel" &&
    out.conversation.id === plan.room
  )
    return out.id;
}

// Sorted enumerable JSON data, including the entire content and details; no getter/toJSON calls.
function canonicalEnvelope(value: unknown): unknown {
  let nodes = 0,
    chars = 0;
  function visit(v: unknown, depth: number): unknown {
    if (++nodes > 2048 || depth > 20) throw new Error("unbounded QA result");
    if (v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)))
      return v;
    if (typeof v === "string") {
      if ((chars += v.length) > 32768) throw new Error("unbounded QA result");
      return v;
    }
    if (!v || typeof v !== "object" || isProxy(v)) throw new Error("not JSON data");
    const arr = Array.isArray(v);
    const proto = Object.getPrototypeOf(v);
    if (arr ? proto !== Array.prototype : proto !== Object.prototype && proto !== null)
      throw new Error("not plain JSON");
    const ks = Object.keys(v);
    if (ks.length > 2048 || (arr && (v.length !== ks.length || ks.some((k, i) => k !== String(i)))))
      throw new Error("not dense JSON");
    const entries: [string, unknown][] = [];
    for (const k of arr ? ks : ks.sort()) {
      if ((chars += k.length) > 32768) throw new Error("unbounded QA keys");
      const d = Object.getOwnPropertyDescriptor(v, k);
      if (!d || !("value" in d)) throw new Error("not JSON data");
      if (d.value === undefined && !arr) continue;
      entries.push([k, visit(d.value, depth + 1)]);
    }
    return arr ? entries.map(([, x]) => x) : Object.fromEntries(entries);
  }
  return visit(value, 0);
}

function envelopeDigest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalEnvelope(value)))
    .digest("hex");
}

export { envelopeDigest as sr01EnvelopeDigest };

function permittedStorage(snapshot: Record<string, unknown>, run: string) {
  const meta = snapshot.__openclaw;
  if (meta !== undefined && !isRecord(meta)) return;
  const alreadyBound = meta !== undefined && Object.hasOwn(meta, "runId");
  if (alreadyBound && meta?.runId !== run) return;
  const storageForm = alreadyBound ? "already-bound" : "add-run-id";
  const expected = { ...snapshot, __openclaw: { ...meta, runId: run } };
  return { storageForm, expectedAppendDigest: envelopeDigest(expected) };
}

function recordRef(bus: SR01Bus, slot: number): string | undefined {
  const row = sr01Read(bus, slot);
  if (!row) return;
  const n = Atomics.load(meta(bus), 4 + slot);
  const bytes = new Uint8Array(bus.data, SR01_HEADER * 4 + slot * SR01_STRIDE, n);
  return "sha256:" + createHash("sha256").update(bytes).digest("hex") + ":" + slot;
}

export function sr01ToolReturn(msg: object, context: () => { session: string; run: string }) {
  const h = local.host;
  if (!h) return;
  safely(h.bus, () => {
    const receiver = selected(h.bus.plan, msg);
    if (!receiver) return;
    const { session, run } = context();
    if (session !== h.bus.plan.session || !token(run)) return;
    if (local.returns.has(msg)) {
      lost(h.bus);
      return;
    }
    const snapshot = canonicalEnvelope(msg);
    if (!isRecord(snapshot)) return;
    const digest = envelopeDigest(snapshot);
    const permitted = permittedStorage(snapshot, run);
    const facts = { session, run, call: h.bus.plan.call, receiver };
    const slot = emit(h, "tool-return", {
      ...facts,
      digest,
      ...(permitted ?? { storageForm: "unsupported" }),
    });
    if (slot === undefined || !permitted) return;
    const ref = recordRef(h.bus, slot);
    if (!ref) {
      lost(h.bus);
      return;
    }
    local.returns.set(msg, {
      ...facts,
      source: h,
      returnDigest: digest,
      toolReturnRef: ref,
      expectedAppendDigest: permitted.expectedAppendDigest,
    });
  });
}

export function sr01WithoutReturn<T>(append: () => T): T {
  const chain = local.chain;
  return chain?.getStore() ? chain.exit(append) : append();
}

export function sr01ReturnContinuation(msg: object, guardRun: string | undefined) {
  const h = local.host;
  if (!h) return;
  return safely(h.bus, () => {
    const captured = local.returns.get(msg);
    if (!captured || captured.source !== h) return;
    local.returns.delete(msg);
    if (guardRun !== captured.run || envelopeDigest(msg) !== captured.returnDigest) {
      lost(h.bus);
      return;
    }
    const chain = (local.chain ??= new AsyncLocalStorage<Captured>());
    let used = false;
    return <T>(append: () => T): T => {
      if (used) {
        lost(h.bus);
        return sr01WithoutReturn(append);
      }
      used = true;
      return chain.run(captured, append);
    };
  });
}

export function sr01BindAppend(
  session: string,
  envelope: unknown,
  message: unknown,
  command: string,
  wire?: string,
) {
  const h = local.host;
  if (!h) return;
  return safely(h.bus, () => {
    const p = h.bus.plan,
      returned = local.chain?.getStore();
    if (
      !returned ||
      returned.source !== h ||
      returned.session !== session ||
      !wire ||
      wire.length > 65536
    )
      return;
    const appendDigest = envelopeDigest(JSON.parse(wire));
    const wireSha256 = createHash("sha256").update(wire, "utf8").digest("hex");
    if (appendDigest !== returned.expectedAppendDigest) return;
    if (
      p.session !== session ||
      !isRecord(message) ||
      message.role !== "toolResult" ||
      message.isError !== false ||
      message.toolName !== "message" ||
      message.toolCallId !== p.call
    )
      return;
    const out = isRecord(message.details) ? message.details.message : undefined;
    if (
      !isRecord(out) ||
      out.accountId !== p.account ||
      out.direction !== "outbound" ||
      !isRecord(out.conversation) ||
      out.conversation.kind !== "channel" ||
      out.conversation.id !== p.room ||
      out.text !== p.nonce ||
      !uuid(out.id) ||
      !isRecord(envelope) ||
      envelope.type !== "message" ||
      !token(envelope.id) ||
      !uuid(command)
    )
      return;
    if (
      returned.call !== message.toolCallId ||
      returned.receiver !== out.id ||
      envelopeDigest(message) !== appendDigest
    )
      return;
    const binding = {
      session,
      run: returned.run,
      call: returned.call,
      receiver: out.id,
      event: envelope.id,
      command,
      returnDigest: returned.returnDigest,
      appendDigest,
      wireSha256,
      toolReturnRef: returned.toolReturnRef,
    };
    const slot = emit(h, "host-bind", binding);
    if (slot !== undefined && Atomics.compareExchange(meta(h.bus), 3, 0, slot + 1) !== 0)
      lost(h.bus);
    return (outcome: string) => emit(h, "host-return", { ...binding, outcome });
  });
}
function bound(s: Source) {
  return sr01Read(s.bus, Atomics.load(meta(s.bus), 3) - 1);
}
export function sr01Reconcile(
  command: string,
  phase: string,
  reply: string,
  native: string,
  outcome: string,
) {
  const h = local.host;
  if (!h) return;
  safely(h.bus, () => {
    if (phase === "appendToolResult" && bound(h)?.command === command)
      emit(h, "host-reconcile", { command, reply, native, outcome });
  });
}
type Admission = {
  databaseIdentity?: { key: string; birthtime?: string };
  executionAuthority?: { physicalIdentity: string; incarnation: string; birthtime?: string };
};
type Flight = {
  source: Source;
  actor: number;
  request: number;
  owner?: Admission;
  control: boolean;
  controlSlot?: number;
};
// Opt-in only: use the actual prepared storage payload, not a planned run/entry or projected final.
function observeControlDecode(
  s: Source,
  c: Record<string, unknown>,
  a: Record<string, unknown>,
  actor: number,
  request: number,
) {
  const expected = s.bus.plan.controlAnswerDigest;
  if (
    !expected ||
    !uuid(c.commandId) ||
    c.phaseId !== "session-manager.append" ||
    !isRecord(a.event) ||
    a.event.type !== "message" ||
    !token(a.event.id) ||
    !isRecord(a.message) ||
    typeof a.message.messageJson !== "string" ||
    a.message.messageJson.length > 65536 ||
    !isRecord(c.target) ||
    !isRecord(c.target.database) ||
    c.target.database.kind !== "file" ||
    c.target.database.physicalIdentity !== s.bus.plan.mainFile
  )
    return;
  const msg: unknown = JSON.parse(a.message.messageJson);
  if (
    !isRecord(msg) ||
    msg.role !== "assistant" ||
    msg.stopReason !== "stop" ||
    !isRecord(msg.__openclaw) ||
    !token(msg.__openclaw.runId) ||
    !Array.isArray(msg.content) ||
    msg.content.length !== 1 ||
    !isRecord(msg.content[0]) ||
    msg.content[0].type !== "text" ||
    typeof msg.content[0].text !== "string"
  )
    return;
  const answerDigest = createHash("sha256").update(msg.content[0].text, "utf8").digest("hex");
  if (answerDigest !== expected) return;
  return emit(s, "control-decoded", {
    session: s.bus.plan.session,
    command: c.commandId,
    event: a.event.id,
    run: msg.__openclaw.runId,
    answerDigest,
    messageDigest: envelopeDigest(msg),
    actor,
    request,
  });
}
export function sr01Enter(
  s: Source,
  raw: unknown,
  actor: number,
  request: number,
  owner?: Admission,
) {
  const previous = local.active,
    previousFlight = local.flight;
  local.active = undefined;
  local.flight = undefined;
  safely(s.bus, () => {
    if (Atomics.load(meta(s.bus), 2) || !isRecord(raw) || !isRecord(raw.input)) return;
    if (healthyBus(s.bus)) {
      if (raw.type === "session.actor.appendTranscriptEvent")
        local.flight = { source: s, actor, request, owner, control: true };
      return; // A healthy bus never selects appendToolResult or opens its observer.
    }
    const c = raw.input;
    if (!isRecord(c.append) || c.append.kind !== "metadata" || !isRecord(c.append.input)) return;
    const a = c.append.input;
    if (!isRecord(a.scope) || a.scope.sessionId !== s.bus.plan.session) return;
    if (raw.type === "session.actor.appendTranscriptEvent") {
      const controlSlot = observeControlDecode(s, c, a, actor, request);
      local.flight = { source: s, actor, request, owner, control: true, controlSlot };
      return;
    }
    if (raw.type !== "session.actor.appendToolResult") return;
    const b = bound(s);
    if (!b || c.commandId !== b.command || !uuid(c.commandId)) return;
    if (
      !isRecord(a.event) ||
      !token(a.event.id) ||
      a.event.type !== "message" ||
      a.event.id !== b.event ||
      !isRecord(c.target) ||
      !isRecord(c.target.database) ||
      c.target.database.kind !== "file" ||
      typeof c.target.database.physicalIdentity !== "string" ||
      !/^\d{1,20}:\d{1,20}$/u.test(c.target.database.physicalIdentity) ||
      !isRecord(a.message) ||
      typeof a.message.messageJson !== "string" ||
      a.message.messageJson.length > 65536 ||
      !token(b.run) ||
      !uuid(b.receiver) ||
      typeof b.returnDigest !== "string" ||
      typeof b.appendDigest !== "string" ||
      typeof b.toolReturnRef !== "string"
    ) {
      lost(s.bus);
      return;
    }
    const wire: unknown = JSON.parse(a.message.messageJson);
    const appendDigest = envelopeDigest(wire);
    const wireSha256 = createHash("sha256").update(a.message.messageJson, "utf8").digest("hex");
    if (
      selected(s.bus.plan, wire) !== b.receiver ||
      appendDigest !== b.appendDigest ||
      wireSha256 !== b.wireSha256
    ) {
      lost(s.bus);
      return;
    }
    const facts = {
      session: a.scope.sessionId,
      run: b.run,
      call: s.bus.plan.call,
      receiver: b.receiver,
      event: a.event.id,
      command: c.commandId,
      returnDigest: b.returnDigest,
      appendDigest,
      wireSha256,
      toolReturnRef: b.toolReturnRef,
      actor,
      request,
    };
    emit(s, "decoded", {
      ...facts,
      optionalIdentityAtDecode: owner?.databaseIdentity ? "present" : "absent",
    });
    local.flight = { source: s, actor, request, owner, control: false };
    local.active = { ...s, ...facts, requestedFile: c.target.database.physicalIdentity };
  });
  return () => {
    const active = local.active;
    if (active)
      emit(active, "execute-end", {
        command: active.command,
        actor: active.actor,
        request: active.request,
      });
    local.active = previous;
    local.flight = previousFlight;
  };
}
export function sr01HasFlight() {
  return local.flight !== undefined;
}

type Opened = { identity: string; incarnation: string; birthtime?: string };
type Granted = { physicalIdentity: string; incarnation: string; birthtime?: string };
export function sr01AfterGrant(
  db: object,
  label: string,
  read: () => { owner?: Admission; opened?: Opened; granted?: Granted },
) {
  const f = local.flight;
  if (!f) return;
  safely(f.source.bus, () => {
    if (
      label !==
      (f.control ? "session.actor.appendTranscriptEvent" : "session.actor.appendToolResult")
    )
      return;
    const healthy = healthyBus(f.source.bus);
    const af = answers.flight;
    if (
      healthy &&
      (!af ||
        !af.healthy ||
        af.s.source !== f.source.source ||
        af.facts.actor !== f.actor ||
        af.facts.request !== f.request)
    )
      return;
    const { owner, opened, granted } = read(),
      a = owner?.databaseIdentity,
      auth = owner?.executionAuthority;
    const c = local.active;
    if (
      !owner ||
      owner !== f.owner ||
      !opened ||
      !granted ||
      !a ||
      opened.identity !== (healthy ? af?.facts.mainFile : f.source.bus.plan.mainFile) ||
      !uuid(opened.incarnation) ||
      a.key !== "file:" + opened.identity ||
      a.birthtime !== opened.birthtime ||
      granted.physicalIdentity !== opened.identity ||
      granted.incarnation !== opened.incarnation ||
      granted.birthtime !== opened.birthtime ||
      (auth &&
        (auth.physicalIdentity !== opened.identity ||
          auth.incarnation !== opened.incarnation ||
          (auth.birthtime !== undefined && auth.birthtime !== opened.birthtime)))
    ) {
      lost(f.source.bus);
      return;
    }
    const file = {
      actor: f.actor,
      request: f.request,
      mainFile: opened.identity,
      generation: opened.incarnation,
      openedRole: "main",
    };
    if (healthy && af) {
      if (
        !af.outer ||
        af.db !== db ||
        !af.tx ||
        af.generation ||
        af.applied ||
        (af.requestedBirth !== undefined && af.requestedBirth !== opened.birthtime)
      ) {
        af.bad = true;
        return;
      }
      af.generation = opened.incarnation;
      afEmit(af, "granted", { openedRole: "main" });
      return;
    }
    if (f.control) {
      emit(
        f.source,
        "control-admitted",
        f.controlSlot === undefined ? file : { ...file, controlSlot: f.controlSlot },
      );
      return;
    }
    if (!c || c.db !== db || !c.transaction || c.requestedFile !== opened.identity || c.attached) {
      lost(f.source.bus);
      return;
    }
    c.attached =
      emit(f.source, "admitted", {
        ...file,
        command: c.command,
        event: c.event,
        transaction: c.transaction,
      }) !== undefined;
  });
}
export function sr01Scoped() {
  return local.active !== undefined;
}
export function sr01Outer(db: object, transaction: string, label?: string) {
  const c = local.active;
  if (!c) return;
  const prior = { transaction: c.transaction, db: c.db, attached: c.attached, row: c.row };
  c.db = db;
  c.attached = false;
  c.row = false;
  c.transaction = label === "session.actor.appendToolResult" ? transaction : undefined;
  if (c.transaction) emit(c, "outer", { command: c.command, transaction });
  return () => {
    Object.assign(c, prior);
  };
}
export function sr01Row(db: object, session: string, event?: string) {
  const c = local.active;
  if (
    !c ||
    !c.attached ||
    !c.transaction ||
    c.db !== db ||
    c.session !== session ||
    c.event !== event
  )
    return;
  const prior = c.row;
  c.row = true;
  return () => {
    c.row = prior;
  };
}
export function sr01Insert(db: object) {
  const c = local.active;
  return !!(c?.row && c.db === db && c.transaction);
}
export function sr01Native(
  db: object,
  op: "insert-run" | "insert-all" | "insert-iterate" | "insert-advance" | "commit" | "rollback",
  transaction?: string,
) {
  const c = local.active;
  if (
    !c?.attached ||
    !c.transaction ||
    db !== c.db ||
    (transaction && transaction !== c.transaction)
  )
    return;
  return safely(c.bus, () => {
    const facts = { command: c.command, transaction: c.transaction!, op, bracket: randomUUID() };
    emit(c, "native-enter", facts);
    return (ok: boolean, error?: unknown) =>
      safely(c.bus, () => {
        const codes: SR01Facts = {};
        if (typeof error === "object" && error !== null) {
          for (const key of [
            "errcode",
            "sqliteCode",
            "sqliteExtendedCode",
            "errno",
            "code",
          ] as const) {
            const value = Object.getOwnPropertyDescriptor(error, key)?.value;
            if (typeof value === "number" && Number.isSafeInteger(value)) codes[key] = value;
          }
        }
        emit(c, "native-leave", { ...facts, result: ok ? "ok" : "threw", ...codes });
      });
  });
}
export function sr01Recovery(db: object, outcome: "auto-rollback" | "rollback" | "unknown") {
  const c = local.active;
  if (c?.attached && c.transaction && c.db === db)
    emit(c, "outer-recovery", { command: c.command, transaction: c.transaction, outcome });
}

// Independent, bounded, answer-only capture. Not registered as an F host or writer endpoint.
// Its own header[3] counts dispatched execute/execute-start credits plus a close bit. No writer waits.
export type SR01Answers = {
  credit?: Readonly<{ actor: number; request: number; nonce: string; state: SharedArrayBuffer }>;
  bus: SR01Bus;
  key: string;
  digests: readonly string[];
  readyThrough?: number;
  selectedReadySlot?: number;
  selectedSource?: string;
};
type AF = {
  healthy?: boolean;
  s: Source;
  facts: SR01Facts;
  requestedBirth?: string;
  db?: object;
  tx?: string;
  outer?: boolean;
  applied?: boolean;
  generation?: string;
  enabledCommit?: boolean;
  started?: boolean;
  nativeSlot?: number;
  installed?: boolean;
  bad?: boolean;
};
const answers = resolveGlobalSingleton(Symbol.for("openclaw.qa.sr01.answer-locals.v1"), () => ({
  carrier: undefined as SR01Bus | undefined,
  offer: undefined as SR01Answers | undefined,
  flight: undefined as AF | undefined,
}));
const hash64 = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/u.test(v);
const ANSWER_CLOSED = 0x40000000;
// Empty tool selectors are deliberately INVALID for validSR01Bus/sr01SubscribeHost.
function healthyBus(v: unknown): v is SR01Bus & { plan: SR01Plan & { lane: "healthy-answer" } } {
  if (
    !isRecord(v) ||
    !isRecord(v.plan) ||
    !(v.data instanceof SharedArrayBuffer) ||
    v.data.byteLength !== SR01_HEADER * 4 + SR01_SLOTS * SR01_STRIDE
  )
    return false;
  const p = v.plan;
  return (
    p.lane === "healthy-answer" &&
    token(p.attempt) &&
    uuid(p.nonce) &&
    p.call === "" &&
    p.account === "" &&
    p.room === "" &&
    hash64(p.controlAnswerDigest) &&
    ((p.session === "" && p.mainFile === "") ||
      (token(p.session) &&
        typeof p.mainFile === "string" &&
        /^\d{1,20}:\d{1,20}$/u.test(p.mainFile)))
  );
}

const CREDIT_COUNT = ANSWER_CLOSED - 1;
const ISSUED = 0,
  ENTERED = 1,
  RETIRING = 2,
  RETIRED = 3;

function creditCell(o: SR01Answers, actor: number, request: number) {
  const c = o.credit;
  if (
    !c ||
    c.actor !== actor ||
    c.request !== request ||
    c.nonce !== o.bus.plan.nonce ||
    !(c.state instanceof SharedArrayBuffer) ||
    c.state.byteLength !== Int32Array.BYTES_PER_ELEMENT
  ) {
    lost(o.bus);
    return;
  }
  return new Int32Array(c.state);
}

function retireCredit(o: SR01Answers, cell: Int32Array, from: number) {
  if (Atomics.compareExchange(cell, 0, from, RETIRING) !== from) return;
  const m = meta(o.bus);
  for (;;) {
    const word = Atomics.load(m, 3);
    if (word < 0 || (word & CREDIT_COUNT) === 0) {
      lost(o.bus);
      return;
    }
    if (Atomics.compareExchange(m, 3, word, word - 1) === word) break;
  }
  Atomics.store(cell, 0, RETIRED);
  Atomics.notify(m, 3);
}

export function srAnswerNotEntered(o: SR01Answers | undefined, actor: number, request: number) {
  if (!o?.credit) return;
  const cell = creditCell(o, actor, request);
  if (cell) retireCredit(o, cell, ISSUED);
}

export function srAnswerCheckTerminal(o: SR01Answers | undefined, actor: number, request: number) {
  if (!o?.credit) return false;
  const cell = creditCell(o, actor, request);
  // A reply or a slot failure is not another writer completion.
  if (cell && Atomics.load(cell, 0) === RETIRED) return true;
  lost(o.bus);
  return false;
}

export function srAnswerSlotLost(o: SR01Answers | undefined) {
  if (o?.credit) lost(o.bus);
}

export function srAnswerAfterStop(o: SR01Answers | undefined, actor: number, request: number) {
  if (!o?.credit) return;
  const cell = creditCell(o, actor, request);
  if (!cell) return;
  const state = Atomics.load(cell, 0);
  if (state === RETIRED) return;
  lost(o.bus);
  // Only called after confirmed retirement of this slot. A half-finished debit is never repeated.
  if (state === ISSUED || state === ENTERED) retireCredit(o, cell, state);
}

export function srHealthyAnswerCarrier(attempt: string, key: string, digest: string) {
  if (
    !isMainThread ||
    process.platform !== "linux" ||
    !token(attempt) ||
    !token(key) ||
    !hash64(digest) ||
    local.host ||
    answers.offer ||
    answers.carrier
  )
    throw new Error("unavailable healthy witness");
  const plan = Object.freeze({
    lane: "healthy-answer",
    attempt,
    session: "",
    mainFile: "",
    account: "",
    room: "",
    call: "",
    nonce: randomUUID(),
    controlAnswerDigest: digest,
  });
  const bus = { plan, data: new SharedArrayBuffer(SR01_HEADER * 4 + SR01_SLOTS * SR01_STRIDE) };
  const host = ready(bus, "gateway");
  if (!host || host.readySlot !== 0) throw new Error("no healthy Gateway readiness");
  const m = meta(bus),
    digests = Object.freeze([digest]);
  answers.carrier = bus;
  answers.offer = { bus, key, digests }; // Warming requests participate in in-flight accounting too.
  let armRequested = false,
    armed = false,
    closed = false;
  const snapshot = (n: number) =>
    Array.from({ length: n }, (_, i) => {
      const row = sr01Read(bus, i);
      if (!row) throw new Error("arm-unpublished-slot");
      return row;
    });
  return {
    async arm(
      session: string,
      mainFile: string,
      untilNs: string,
      acknowledge: (cut: {
        prefix: string;
        count: number;
        source: string;
        readySlot: number;
        routeSlot: number;
        firstCount: number;
        finalWord: number;
        cutNs: string;
        tid: number;
        taskBirth: string;
        nodeThreadId: number;
        processBirth: string;
        boot: string;
        pidNs: string;
        mountNs: string;
      }) => void,
    ) {
      if (
        closed ||
        armRequested ||
        armed ||
        answers.carrier !== bus ||
        !token(session) ||
        !/^\d{1,20}:\d{1,20}$/u.test(mainFile)
      )
        throw new Error("arm-state-or-input");
      armRequested = true;
      if (typeof untilNs !== "string" || !/^[1-9]\d{0,19}$/u.test(untilNs))
        throw new Error("arm-clock-invalid");
      const end = BigInt(untilNs);
      if (end - process.hrtime.bigint() > 160_000_000_000n) throw new Error("arm-clock-invalid");
      const readWord = () => {
        const word = Atomics.load(m, 3);
        if (closed || answers.carrier !== bus || Atomics.load(m, 2) || (word & ANSWER_CLOSED) !== 0)
          throw new Error("arm-ledger-closed");
        if (Atomics.load(m, 1) || word < 0) throw new Error("arm-ledger-loss");
        return word;
      };
      let firstCount: number | undefined;
      for (;;) {
        const word = readWord();
        firstCount ??= word & CREDIT_COUNT;
        const left = end - process.hrtime.bigint();
        if (left <= 0n)
          throw new Error(word & CREDIT_COUNT ? "arm-drain-unconfirmed" : "arm-work-deadline");
        if ((word & CREDIT_COUNT) === 0) break;
        const wake = Atomics.waitAsync(m, 3, word, Number(left) / 1e6);
        // Loss uses a separate latch; recheck it after registration to cover notify-before-wait.
        try {
          readWord();
        } catch (error) {
          if (wake.async) Atomics.notify(m, 3);
          throw error;
        }
        if (wake.async) await wake.value;
      }
      // No await from this fresh prefix through publication and ACK enqueue. Only the
      // Gateway isolate issues healthy offers; worker isolates can only finish their existing tickets.
      const n = Atomics.load(m, 0);
      if (n < 2) throw new Error("arm-no-writer");
      if (n >= 32) throw new Error("arm-slot-cap");
      const prefix = snapshot(n);
      if (prefix.some((row) => row.kind !== "ready" && row.kind !== "endpoint-target"))
        throw new Error("arm-prefix-kind");
      const readyRows = prefix.filter((row) => row.kind === "ready");
      const routes = prefix.filter((row) => row.kind === "endpoint-target");
      const route = routes[0];
      // One completed empty-session creation, not a census of plausible writers.
      if (!route || routes.length === 0) throw new Error("arm-route-missing");
      if (routes.length !== 1) throw new Error("arm-route-competing");
      if (route.operation !== "creation-replace") throw new Error("arm-route-operation");
      if (route.key !== key) throw new Error("arm-route-key");
      if (route.session !== session) throw new Error("arm-route-session");
      if (route.mainFile !== mainFile) throw new Error("arm-route-file");
      if (
        !uuid(route.source) ||
        typeof route.readySlot !== "number" ||
        !Number.isSafeInteger(route.readySlot) ||
        typeof route.seq !== "number" ||
        route.readySlot <= 0 ||
        route.readySlot >= route.seq ||
        typeof route.actor !== "number" ||
        !Number.isSafeInteger(route.actor) ||
        route.actor < 0 ||
        typeof route.request !== "number" ||
        !Number.isSafeInteger(route.request) ||
        route.request < 0
      )
        throw new Error("arm-route-identity");
      if (new Set(readyRows.map((row) => row.source)).size !== readyRows.length)
        throw new Error("arm-source-competing");
      const selected = prefix[route.readySlot];
      if (
        !selected ||
        selected.kind !== "ready" ||
        selected.seq !== route.readySlot ||
        (selected.role !== "thread" && selected.role !== "shared-host") ||
        selected.source !== route.source
      )
        throw new Error("arm-ready-mismatch");
      const gateway = prefix[0];
      if (
        !gateway ||
        gateway.kind !== "ready" ||
        gateway.role !== "gateway" ||
        gateway.pid !== process.pid ||
        selected.pid !== gateway.pid ||
        typeof selected.processBirth !== "string" ||
        !/^[1-9][0-9]*$/u.test(selected.processBirth) ||
        selected.processBirth !== gateway.processBirth ||
        typeof selected.tid !== "number" ||
        !Number.isSafeInteger(selected.tid) ||
        selected.tid <= 0 ||
        selected.tid === selected.pid ||
        typeof selected.taskBirth !== "string" ||
        !/^[1-9][0-9]*$/u.test(selected.taskBirth) ||
        typeof selected.nodeThreadId !== "number" ||
        !Number.isSafeInteger(selected.nodeThreadId) ||
        selected.nodeThreadId <= 0 ||
        !uuid(selected.boot) ||
        selected.boot !== gateway.boot ||
        typeof selected.pidNs !== "string" ||
        !/^pid:\[\d+\]$/u.test(selected.pidNs) ||
        selected.pidNs !== gateway.pidNs ||
        typeof selected.mountNs !== "string" ||
        !/^mnt:\[\d+\]$/u.test(selected.mountNs) ||
        selected.mountNs !== gateway.mountNs
      )
        throw new Error("arm-ready-mismatch");
      const prefixSha256 = createHash("sha256").update(JSON.stringify(prefix)).digest("hex");
      const finalWord = readWord(),
        cut = process.hrtime.bigint();
      if (finalWord !== 0 || firstCount === undefined || Atomics.load(m, 0) !== n)
        throw new Error("arm-boundary-changed");
      if (cut >= end) throw new Error("arm-work-deadline");
      const scoped = { data: bus.data, plan: Object.freeze({ ...plan, session, mainFile }) };
      armed = true;
      answers.offer = {
        bus: scoped,
        key,
        digests,
        readyThrough: n - 1,
        selectedSource: route.source,
        selectedReadySlot: route.readySlot,
      };
      acknowledge({
        prefix: prefixSha256,
        count: n,
        source: route.source,
        readySlot: route.readySlot,
        routeSlot: route.seq,
        firstCount,
        finalWord,
        cutNs: cut.toString(),
        tid: selected.tid,
        taskBirth: selected.taskBirth,
        nodeThreadId: selected.nodeThreadId,
        processBirth: selected.processBirth,
        boot: selected.boot,
        pidNs: selected.pidNs,
        mountNs: selected.mountNs,
      });
    },
    close() {
      if (closed || answers.carrier !== bus) throw new Error("healthy seal reused");
      closed = true;
      answers.offer = undefined;
      answers.carrier = undefined;
      const pending = Atomics.or(m, 3, ANSWER_CLOSED);
      Atomics.store(m, 2, 1);
      Atomics.notify(m, 3);
      const n = Atomics.load(m, 0);
      if (!armed || pending !== 0 || n < 2 || n > 32 || Atomics.load(m, 1))
        throw new Error("incomplete healthy seal");
      const rows = snapshot(n);
      if (Atomics.load(m, 0) !== n || Atomics.load(m, 1)) throw new Error("changed healthy seal");
      return { complete: true, count: n, rows };
    },
  };
}
export function srAnswerOffer(actor: number, request: number) {
  const o = answers.offer;
  if (!o) return;
  const m = meta(o.bus);
  if (answers.carrier && healthyBus(o.bus)) {
    const copy: SR01Answers = {
      ...o,
      credit: {
        actor,
        request,
        nonce: o.bus.plan.nonce,
        state: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
      },
    };
    for (;;) {
      const word = Atomics.load(m, 3);
      if ((word & ANSWER_CLOSED) !== 0) return;
      if (word < 0 || (word & CREDIT_COUNT) === CREDIT_COUNT) {
        lost(o.bus);
        return;
      }
      if (Atomics.compareExchange(m, 3, word, word + 1) === word) return copy;
    }
  }
  const prev = Atomics.add(m, 3, 1);
  if (prev < 0 || (prev & ANSWER_CLOSED) !== 0) {
    Atomics.sub(m, 3, 1);
    return;
  }
  return o;
}
export function srAnswerOpen(plan: SR01Plan, key: string, digests: readonly string[]) {
  if (
    answers.offer ||
    !isMainThread ||
    !token(key) ||
    digests.length !== 3 ||
    !digests.every(hash64) ||
    new Set(digests).size !== 3 ||
    digests[0] !== plan.controlAnswerDigest
  )
    throw new Error("unsupported answer witness");
  const bus: SR01Bus = {
    plan: Object.freeze({ ...plan }),
    data: new SharedArrayBuffer(SR01_HEADER * 4 + SR01_SLOTS * SR01_STRIDE),
  };
  if (!validSR01Bus(bus)) throw new Error("unsupported answer scope");
  const offer = { bus, key, digests: Object.freeze([...digests]) };
  answers.offer = offer;
  const m = meta(bus);
  return {
    raw(i: number) {
      if (!Number.isInteger(i) || i < 0 || i >= 32) return;
      const n = Atomics.load(m, 4 + i);
      if (n > 0 && n <= SR01_STRIDE)
        return Buffer.from(new Uint8Array(bus.data, SR01_HEADER * 4 + i * SR01_STRIDE, n)).toString(
          "utf8",
        );
    },
    close() {
      if (answers.offer === offer) answers.offer = undefined;
      const prev = Atomics.or(m, 3, ANSWER_CLOSED);
      Atomics.store(m, 2, 1);
      const count = Atomics.load(m, 0);
      return { count, complete: prev === 0 && count <= 32 && !Atomics.load(m, 1) };
    },
  };
}
function afEmit(f: AF, kind: string, extra: SR01Facts = {}) {
  return emit(f.s, kind, {
    ...f.facts,
    ...(f.tx ? { transaction: f.tx } : {}),
    ...(f.generation ? { generation: f.generation } : {}),
    ...extra,
  });
}
export function srAnswerEnter(
  offer: SR01Answers | undefined,
  readySource: Source | undefined,
  raw: unknown,
  actor: number,
  request: number,
) {
  // Shadow a re-entrant command; another command must never inherit the selected one.
  const previous = answers.flight;
  answers.flight = undefined;
  const restore = () => {
    answers.flight = previous;
  };
  if (!offer) return restore;
  const b = offer.bus;
  let cell: Int32Array | undefined;
  const restoreClaim = () => {
    restore();
    if (cell) retireCredit(offer, cell, ENTERED);
  };
  try {
    const healthy = healthyBus(b);
    if (healthy) {
      const c = creditCell(offer, actor, request);
      if (!c || Atomics.compareExchange(c, 0, ISSUED, ENTERED) !== ISSUED) {
        lost(b);
        return restore;
      }
      cell = c;
    }
    if (
      (!healthy && !validSR01Bus(b)) ||
      !token(offer.key) ||
      !Array.isArray(offer.digests) ||
      offer.digests.length !== (healthy ? 1 : 3) ||
      (!healthy && offer.credit)
    ) {
      if (healthy || offer.credit) lost(b);
      return restoreClaim;
    }
  } catch {
    if (cell) lost(b);
    return restoreClaim;
  }
  const m = meta(b);
  let thisFlight: AF | undefined;
  let warmReturn: ((returned: boolean, outcome: unknown) => void) | undefined;
  safely(b, () => {
    if (healthyBus(b) && offer.readyThrough === undefined) {
      // Observe the already-required empty-session creation. No additional database request.
      if (
        !readySource ||
        readySource.readySlot === undefined ||
        !healthyBus(readySource.bus) ||
        readySource.bus.plan.nonce !== b.plan.nonce ||
        sr01Read(readySource.bus, 0)?.source !== sr01Read(b, 0)?.source ||
        !isRecord(raw) ||
        raw.type !== "session.entries.replace" ||
        !isRecord(raw.input)
      )
        return;
      const init = raw.input.initializeTranscript,
        replacements = raw.input.replacements;
      if (!isRecord(init) || init.sessionKey !== offer.key) return;
      const item =
        Array.isArray(replacements) && replacements.length === 1 ? replacements[0] : undefined;
      if (
        !token(init.sessionId) ||
        !isRecord(item) ||
        item.sessionKey !== init.sessionKey ||
        !isRecord(item.entry) ||
        item.entry.sessionId !== init.sessionId
      ) {
        lost(b);
        return;
      }
      const key = init.sessionKey,
        session = init.sessionId,
        source = readySource.source,
        readySlot = readySource.readySlot;
      warmReturn = (returned, value) => {
        if (!returned || !isRecord(value) || !isRecord(value.publication)) {
          lost(b);
          return;
        }
        const pub = value.publication;
        const entry: unknown = pub.current instanceof Map ? pub.current.get(key) : undefined;
        if (
          pub.kind !== "session-entry-replacements" ||
          !(pub.previous instanceof Map) ||
          pub.previous.has(key) ||
          !isRecord(entry) ||
          entry.sessionId !== session ||
          !isRecord(pub.source) ||
          typeof pub.source.identity !== "string" ||
          !/^\d{1,20}:\d{1,20}$/u.test(pub.source.identity)
        ) {
          lost(b);
          return;
        }
        emit({ bus: b, source }, "endpoint-target", {
          operation: "creation-replace",
          key,
          session,
          mainFile: pub.source.identity,
          readySlot,
          actor,
          request,
        });
      };
      return;
    }
    if (
      Atomics.load(m, 2) ||
      !isRecord(raw) ||
      raw.type !== "session.actor.appendTranscriptEvent" ||
      !isRecord(raw.input)
    )
      return;
    const c = raw.input,
      t = c.target,
      app = c.append;
    if (
      !uuid(c.commandId) ||
      c.phaseId !== "session-manager.append" ||
      !isRecord(t) ||
      t.sessionKey !== offer.key ||
      !isRecord(t.database) ||
      t.database.kind !== "file" ||
      t.database.physicalIdentity !== b.plan.mainFile ||
      !isRecord(app) ||
      app.kind !== "metadata" ||
      !isRecord(app.input)
    )
      return;
    const a = app.input;
    if (
      !isRecord(a.scope) ||
      a.scope.sessionId !== b.plan.session ||
      !isRecord(a.event) ||
      a.event.type !== "message" ||
      !token(a.event.id) ||
      !isRecord(a.message) ||
      typeof a.message.messageJson !== "string" ||
      a.message.messageJson.length > 65536
    )
      return;
    const msg: unknown = JSON.parse(a.message.messageJson);
    if (
      !isRecord(msg) ||
      msg.role !== "assistant" ||
      msg.stopReason !== "stop" ||
      !isRecord(msg.__openclaw) ||
      !token(msg.__openclaw.runId) ||
      !Array.isArray(msg.content) ||
      msg.content.length !== 1 ||
      !isRecord(msg.content[0]) ||
      msg.content[0].type !== "text" ||
      typeof msg.content[0].text !== "string"
    )
      return;
    const digest = createHash("sha256").update(msg.content[0].text, "utf8").digest("hex"),
      i = offer.digests.indexOf(digest);
    if (i < 0) {
      if (healthyBus(b)) lost(b); // Another final assistant append in the armed session.
      return;
    }
    if (Atomics.load(m, 2)) {
      lost(b);
      return;
    }
    // An already attested carrier may outlive F's sink. Read only its original immutable ready
    // slot; do not reopen/re-enable F, copy its clock or equate JS threadId to a Linux TID.
    const rr =
      readySource && readySource.readySlot !== undefined
        ? sr01Read(readySource.bus, readySource.readySlot)
        : undefined;
    if (
      !rr ||
      !readySource ||
      rr.kind !== "ready" ||
      rr.source !== readySource.source ||
      rr.attempt !== b.plan.attempt ||
      (healthyBus(b)
        ? !healthyBus(readySource.bus) ||
          readySource.bus.plan.nonce !== b.plan.nonce ||
          sr01Read(b, 0)?.source !== sr01Read(readySource.bus, 0)?.source ||
          offer.readyThrough === undefined ||
          readySource.readySlot! > offer.readyThrough ||
          readySource.source !== offer.selectedSource ||
          readySource.readySlot !== offer.selectedReadySlot
        : readySource.bus.plan.mainFile !== b.plan.mainFile) ||
      rr.pid !== process.pid ||
      rr.nodeThreadId !== threadId ||
      (rr.role !== "thread" && rr.role !== "shared-host")
    ) {
      emit({ bus: b, source: "unbound" }, "unavailable", {
        turn: ["C", "F", "R"][i]!,
        event: a.event.id,
        run: msg.__openclaw.runId,
      });
      return;
    }
    const facts = {
      turn: ["C", "F", "R"][i]!,
      session: b.plan.session,
      run: msg.__openclaw.runId,
      event: a.event.id,
      command: c.commandId,
      digest,
      actor,
      request,
      key: offer.key,
      mainFile: b.plan.mainFile,
      readySlot: readySource.readySlot!,
    };
    const f: AF = {
      healthy: healthyBus(b),
      s: { bus: b, source: readySource.source },
      facts: healthyBus(b) ? { ...facts, messageDigest: envelopeDigest(msg) } : facts,
      requestedBirth: typeof t.database.birthtime === "string" ? t.database.birthtime : undefined,
    };
    thisFlight = f;
    answers.flight = f;
    afEmit(f, "candidate");
  });
  return (returned?: boolean, outcome?: unknown) => {
    try {
      if (warmReturn) safely(b, () => warmReturn!(returned === true, outcome));
      if (thisFlight)
        safely(b, () => {
          afEmit(thisFlight!, "end", {
            installed: thisFlight!.installed ? 1 : 0,
            bad: thisFlight!.bad ? 1 : 0,
            ...(thisFlight!.healthy
              ? {
                  executeReturned: returned === true ? 1 : 0,
                  outcome: !returned
                    ? "threw"
                    : !isRecord(outcome)
                      ? "unknown"
                      : outcome.kind === "committed"
                        ? Object.hasOwn(outcome, "failure")
                          ? "committed-failure"
                          : "committed"
                        : outcome.kind === "rolled-back"
                          ? "rolled-back"
                          : "unknown",
                }
              : {}),
          });
        });
    } finally {
      restoreClaim();
      if (!cell) Atomics.sub(m, 3, 1); // separate legacy answer-only ledger
    }
  };
}
export function srAnswerActive() {
  return answers.flight !== undefined;
}
export function srAnswerOuter(
  db: object,
  tx: string,
  label: string | undefined,
  reserved: boolean,
) {
  const f = answers.flight;
  if (!f) return;
  if (reserved || f.db || !uuid(tx) || label !== "session.actor.appendTranscriptEvent") {
    // A preliminary read may have its own unrelated scope. A nested settlement within our
    // selected outer, a second selected outer, or a reserved outer isn't supported.
    if (f.outer || label === "session.actor.appendTranscriptEvent") f.bad = true;
    return;
  }
  f.db = db;
  f.tx = tx;
  f.outer = true;
  return () => {
    f.outer = false;
  };
}
// Called with the pre-projection, unabridged actor receipt inside its existing write transaction.
// No DB query or authority decision. The supplied identity read runs only on the selected branch.
export function srAnswerFresh(
  db: { isTransaction: boolean; isOpen: boolean },
  receipt: unknown,
  identity: () => { identity: string; incarnation: string; birthtime?: string },
) {
  const f = answers.flight;
  if (!f) return;
  return safely(f.s.bus, () => {
    if (f.applied) {
      f.bad = true;
      return;
    }
    if (
      !f.outer ||
      f.db !== db ||
      f.bad ||
      !db.isOpen ||
      !db.isTransaction ||
      !isRecord(receipt) ||
      receipt.kind !== "session-actor-committed" ||
      receipt.commandId !== f.facts.command ||
      receipt.phase !== "appendTranscriptEvent" ||
      receipt.phaseId !== "session-manager.append" ||
      !isRecord(receipt.postimage) ||
      !isRecord(receipt.postimage.target) ||
      receipt.postimage.target.sessionKey !== f.facts.key
    )
      return;
    const p = receipt.postimage,
      target = p.target;
    if (
      !isRecord(target) ||
      !isRecord(target.database) ||
      target.database.kind !== "file" ||
      target.database.physicalIdentity !== f.facts.mainFile ||
      !isRecord(p.entry) ||
      p.entry.sessionId !== f.facts.session ||
      !isRecord(receipt.transcript)
    )
      return;
    const transcript = receipt.transcript,
      app = transcript.append;
    if (
      !isRecord(app) ||
      app.kind !== "metadata" ||
      !isRecord(app.value) ||
      !isRecord(app.value.snapshot) ||
      app.value.snapshot.ok !== true ||
      !isRecord(app.value.snapshot.value)
    )
      return;
    const r = app.value.snapshot.value.result,
      list = transcript.appendedMessages;
    if (
      !isRecord(r) ||
      r.appended !== true ||
      r.messageId !== f.facts.event ||
      !Array.isArray(list) ||
      list.length !== 1 ||
      !isRecord(list[0]) ||
      list[0].appended !== true ||
      list[0].messageId !== r.messageId
    )
      return;
    const opened = identity();
    if (
      opened.identity !== f.facts.mainFile ||
      (f.healthy && f.generation !== opened.incarnation) ||
      !uuid(opened.incarnation) ||
      (f.requestedBirth !== undefined && f.requestedBirth !== opened.birthtime) ||
      (target.database.birthtime !== undefined && target.database.birthtime !== opened.birthtime)
    )
      return;
    f.generation = opened.incarnation;
    f.applied = true;
    afEmit(f, "fresh", f.healthy ? { appended: 1 } : {});
    // Called from THIS staged state's actual commit() only. Do not use callback time for COMMIT.
    return (afterRemember = false) => {
      if (!!f.healthy !== afterRemember) return;
      return safely(f.s.bus, () => {
        if (f.bad || f.installed || answers.flight !== f || !db.isOpen || db.isTransaction) {
          f.bad = true;
          return;
        }
        f.installed = true;
        if (f.nativeSlot === undefined) {
          afEmit(f, "install-upper-only");
          return;
        }
        afEmit(f, "installed", { nativeSlot: f.nativeSlot });
      });
    };
  });
}
// Arm only the exact outer managed step. A savepoint release, ad-hoc SQL COMMIT, and another
// database/transaction cannot use this aperture.
export function srAnswerCommitStep(db: object, tx: string) {
  const f = answers.flight;
  if (!f || f.bad || !f.outer || f.db !== db || f.tx !== tx || !f.applied) return;
  if (f.enabledCommit || f.started) {
    f.bad = true;
    return;
  }
  f.enabledCommit = true;
  return () => {
    f.enabledCommit = false;
  };
}
// At the captured native prototype call, AFTER admission and before any stepped/finish publication.
// No disk I/O, SQL, await, model or observer callback inside the bracket.
export function srAnswerNativeStart(db: { isTransaction: boolean }, sql: string, control: boolean) {
  const f = answers.flight;
  if (!f || f.bad || !f.applied || f.db !== db) return;
  if (!control) return;
  return safely(f.s.bus, () => {
    if (sql !== "COMMIT" || !f.enabledCommit || !f.outer || f.started || !db.isTransaction) {
      f.bad = true;
      return;
    }
    f.started = true;
    const lo = process.hrtime.bigint().toString();
    return (ok: boolean) =>
      safely(f.s.bus, () => {
        const hi = process.hrtime.bigint().toString();
        if (!ok || db.isTransaction) {
          f.bad = true;
          afEmit(f, "native-unconfirmed");
          return;
        }
        f.nativeSlot = afEmit(f, "native-commit", { loNs: lo, hiNs: hi });
      });
  });
}

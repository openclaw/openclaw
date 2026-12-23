import { createHash } from "node:crypto";
import {
  type DecisionInput,
  type Support,
  rankForward,
  structuralCuts,
} from "./lineage-planner.ts";

type Obj = Record<string, unknown>;
export type CheckpointPins = Readonly<{
  trial: string;
  revision: string;
  reportSha256: string;
  readySha256: string;
  observationSha256: string;
  supervisorNowNs: string;
}>;
export type LiveCheckpoint = Readonly<{
  pins: CheckpointPins;
  report: Uint8Array;
  members: Readonly<Record<string, Uint8Array>>;
}>;
export type EligibleChoice = Readonly<{ id: string; member: string }>;
export type CBinding = Readonly<{
  attempt: string;
  revision: string;
  session: string;
  key: string;
  run: string;
  rpc: string;
  epoch: number;
  event: string;
  command: string;
  pid: number;
  birth: string;
  source: string;
  generation: string;
  mainFile: string;
  fsid: string;
}>;
export type Nomination = Readonly<{
  cut: string;
  choice: string;
  cutRef: string;
  supportRefs: readonly string[];
  witnessRef: string;
  sources: readonly string[];
  report: string;
  ready: string;
  observation: string;
  control: CBinding;
}>;
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const digest = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
function must(x: unknown): asserts x {
  if (!x) throw new Error("incomplete live evidence");
}
function obj(x: unknown): Obj {
  must(x && typeof x === "object" && !Array.isArray(x));
  return x as Obj;
}
function list(x: unknown): unknown[] {
  must(Array.isArray(x) && x.length <= 256);
  return x;
}
function text(x: unknown): string {
  must(typeof x === "string" && x.length > 0 && x.length <= 512);
  return x;
}
function index(x: unknown): number {
  must(typeof x === "number" && Number.isSafeInteger(x) && x >= 0);
  return x;
}
function decode(b: Uint8Array, h: unknown): Obj {
  must(b instanceof Uint8Array && b.byteLength > 0 && b.byteLength <= 1_048_576 && digest(h));
  const bytes = Buffer.from(b);
  must(sha(bytes) === h);
  return obj(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
}
function strings(x: unknown) {
  const a = list(x).map(text);
  must(a.length && new Set(a).size === a.length);
  return a;
}
const esc = (x: string) => x.replaceAll("~", "~0").replaceAll("/", "~1");
const sig = (cut: readonly string[]) => JSON.stringify([...cut].sort());

type ResolvedSource = readonly [locator: string, memberSha256: string, valueSha256: string];
type InspectionPlan = Readonly<{
  supportRefs: readonly string[];
  witnessSources: Readonly<Record<string, readonly ResolvedSource[]>>;
  input: DecisionInput;
  ranks: ReturnType<typeof rankForward>["ranks"];
  winner: string;
}>;

export function nominateStorage(
  checkpoint: LiveCheckpoint,
  eligible: readonly EligibleChoice[],
): Readonly<{
  decision: "INSPECTED_CLOSE";
  admittedMenu: readonly [];
  nomination: Nomination | null;
}> {
  return planStorageInspection(checkpoint, eligible).result;
}

export function planStorageInspection(
  checkpoint: LiveCheckpoint,
  eligible: readonly EligibleChoice[],
) {
  const close = (nomination: Nomination | null, planner: InspectionPlan | null = null) => ({
    result: Object.freeze({
      decision: "INSPECTED_CLOSE" as const,
      admittedMenu: Object.freeze([] as const),
      nomination,
    }),
    planner,
  });
  try {
    const { pins } = checkpoint;
    const r = decode(checkpoint.report, pins.reportSha256),
      hashes = obj(r.membersSha256);
    must(
      r.schema === "sr01-live-healthy-known-cuts-v1" &&
        r.phase === "provisional-before-close" &&
        r.trial === text(pins.trial) &&
        r.commit === pins.revision &&
        /^[a-f0-9]{40}$/.test(pins.revision) &&
        r.readySha256 === pins.readySha256 &&
        r.observationSha256 === pins.observationSha256 &&
        list(r.missingJoins).length === 0 &&
        list(r.admittedMenu).length === 0,
    );
    const allowed = new Set([
      "live-ready.json",
      "observation.json",
      "store-live.json",
      "storage.json",
      "writer-arm.json",
    ]);
    const cache = new Map<string, Obj>();
    function member(name: string): Obj {
      must(
        allowed.has(name) && Object.hasOwn(hashes, name) && Object.hasOwn(checkpoint.members, name),
      );
      let v = cache.get(name);
      if (!v) {
        v = decode(checkpoint.members[name]!, hashes[name]);
        cache.set(name, v);
      }
      return v;
    }
    function resolve(locator: string): ResolvedSource {
      const at = locator.indexOf("#/");
      must(at > 0);
      const name = locator.slice(0, at);
      let value: unknown = member(name);
      for (const encoded of locator.slice(at + 2).split("/")) {
        must(encoded && !/~(?![01])/.test(encoded));
        const k = encoded.replaceAll("~1", "/").replaceAll("~0", "~");
        must(value !== null && typeof value === "object" && Object.hasOwn(value, k));
        value = (value as Obj)[k];
      }
      const memberSha256 = hashes[name];
      must(value !== null && value !== undefined && digest(memberSha256));
      return [locator, memberSha256, sha(JSON.stringify(value))];
    }
    must(
      hashes["live-ready.json"] === pins.readySha256 &&
        hashes["observation.json"] === pins.observationSha256,
    );
    const ready = member("live-ready.json"),
      o = member("observation.json"),
      store = member("store-live.json"),
      storage = member("storage.json"),
      arm = member("writer-arm.json"),
      join = obj(r.healthyWriterJoin);
    must(
      ready.schema === "cc-healthy-live-ready-v1" &&
        ready.attempt === pins.trial &&
        ready.pin === pins.revision &&
        ready.clickState === "returned" &&
        !list(ready.admittedMenu).length &&
        ready.observationSha256 === pins.observationSha256 &&
        o.attempt === pins.trial &&
        o.pin === pins.revision &&
        store.attempt === pins.trial &&
        store.revision === pins.revision &&
        store.readySha256 === pins.readySha256 &&
        store.observationSha256 === pins.observationSha256 &&
        arm.schema === "healthy-answer-arm-v1" &&
        arm.attempt === pins.trial &&
        arm.pin === pins.revision,
    );
    const packet = obj(o.answerWriter),
      rows = list(packet.rows).map(obj),
      run = text(o.run),
      rpc = text(o.rpc),
      key = text(o.key),
      session = text(o.session),
      mainFile = text(o.mainFile),
      pid = index(o.pid),
      birth = text(store.startTicks);
    must(
      packet.schema === "healthy-answer-seal-v1" &&
        packet.complete === true &&
        packet.scope === "retrospective" &&
        rows.length <= 32 &&
        rows.length === packet.count &&
        rows.every((x, i) => x.seq === i && x.attempt === pins.trial) &&
        sha(JSON.stringify(rows)) === packet.rowsSha256 &&
        packet.rowsSha256 === join.slotsSha256 &&
        arm.count === index(arm.count) &&
        Number(arm.count) < rows.length &&
        sha(JSON.stringify(rows.slice(0, Number(arm.count)))) === arm.prefix &&
        hashes["writer-arm.json"] === packet.armSha256 &&
        packet.armSha256 === join.armSha256,
    );
    const grantRows = rows.filter((x) => x.kind === "granted"),
      nativeRows = rows.filter((x) => x.kind === "native-commit");
    must(grantRows.length === 1 && nativeRows.length === 1);
    const g = grantRows[0]!,
      commit = nativeRows[0]!,
      route = rows[index(join.routeSlot)],
      writer = rows[index(join.readySlot)],
      source = text(g.source),
      generation = text(g.generation),
      command = text(g.command),
      event = text(g.event);
    must(
      writer &&
        route &&
        writer.kind === "ready" &&
        ["thread", "shared-host"].includes(String(writer.role)) &&
        route.kind === "endpoint-target" &&
        route.source === source &&
        route.readySlot === writer.seq &&
        route.seq !== writer.seq &&
        index(writer.seq) < index(route.seq) &&
        index(route.seq) < index(arm.count) &&
        index(arm.count) <= index(g.seq) &&
        writer.seq !== 0 &&
        route.operation === "creation-replace" &&
        route.key === key &&
        route.session === session &&
        route.mainFile === mainFile &&
        arm.source === source &&
        join.writerSource === source &&
        writer.source === source &&
        g.readySlot === writer.seq &&
        arm.readySlot === writer.seq &&
        arm.routeSlot === route.seq &&
        join.generation === generation &&
        join.command === command &&
        join.event === event &&
        g.turn === "C" &&
        g.run === run &&
        g.session === session &&
        g.key === key &&
        g.mainFile === mainFile &&
        g.openedRole === "main" &&
        index(join.actor) === index(g.actor) &&
        index(join.request) === index(g.request) &&
        join.transaction === text(g.transaction) &&
        [
          "command",
          "event",
          "source",
          "generation",
          "transaction",
          "run",
          "mainFile",
          "readySlot",
          "session",
          "key",
          "actor",
          "request",
        ].every((k) => commit[k] === g[k]) &&
        index(commit.seq) > index(g.seq) &&
        join.pendingAtLiveCut === "not-established",
    );
    const read = obj(o.read),
      openRead = obj(obj(ready.opening).read),
      send = obj(o.send);
    must(
      pid > 0 &&
        pid === store.pid &&
        pid === arm.pid &&
        pid === packet.pid &&
        pid === ready.pid &&
        pid === writer.pid &&
        birth === arm.processBirth &&
        birth === packet.processBirth &&
        birth === writer.processBirth &&
        birth === ready.startTicks &&
        text(store.boot) === writer.boot &&
        text(store.mountNs) === writer.mountNs &&
        text(store.pidNs) === writer.pidNs &&
        store.mainFile === mainFile &&
        arm.mainFile === mainFile &&
        ready.mainFile === mainFile &&
        read.mainFile === mainFile &&
        openRead.mainFile === mainFile &&
        openRead.leaf === event &&
        read.leaf === event &&
        ready.rpc === rpc &&
        ready.run === run &&
        ready.key === key &&
        ready.session === session &&
        send.run === run &&
        send.session === session &&
        send.rpc === rpc &&
        arm.session === session &&
        arm.key === key &&
        /^\d+:[1-9]\d*$/.test(mainFile) &&
        mainFile.split(":")[0] === storage.stateDev &&
        o.stateDev === storage.stateDev &&
        store.fsid === text(storage.fsid) &&
        index(store.writeHandles) > 0,
    );
    must(
      /^[1-9][0-9]{0,19}$/.test(text(pins.supervisorNowNs)) &&
        /^[1-9][0-9]{0,19}$/.test(text(ready.untilNs)) &&
        index(store.begin) <= index(store.end) &&
        join.laterOpenSampleBeginNs === String(store.begin) &&
        BigInt(index(store.end)) <= BigInt(pins.supervisorNowNs) &&
        BigInt(pins.supervisorNowNs) < BigInt(text(ready.untilNs)),
    );
    const fresh = obj(packet.read);
    must(
      fresh.mainFile === mainFile &&
        fresh.session === session &&
        fresh.run === run &&
        fresh.event === event &&
        fresh.leaf === event &&
        read.session === session &&
        read.sessionKey === key &&
        obj(ready.opening).domEntry === event &&
        o.domEntry === event &&
        store.fsid !== "00000000-0000-0000-0000-000000000000" &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(text(store.fsid)) &&
        /^[1-9][0-9]*$/.test(birth),
    );
    const control = Object.freeze({
      attempt: pins.trial,
      revision: pins.revision,
      session,
      key,
      run,
      rpc,
      epoch: index(o.epoch),
      event,
      command,
      pid,
      birth,
      source,
      generation,
      mainFile,
      fsid: text(store.fsid),
    });
    const supports = list(r.knownSupports).map(strings),
      witnesses = obj(r.witnesses),
      structure = obj(r.structure);
    must(
      supports.length > 0 &&
        supports.length <= 24 &&
        structure.scope === "known-only" &&
        new Set(supports.map(sig)).size === supports.length,
    );
    const atoms = new Set(supports.flat());
    must(atoms.size <= 10 && Object.keys(witnesses).length === atoms.size);
    const resolved = new Map<string, ResolvedSource[]>();
    for (const atom of atoms) {
      must(Object.hasOwn(witnesses, atom));
      resolved.set(atom, strings(obj(witnesses[atom]).sources).map(resolve));
    }
    const cuts = list(structure.cuts).map(strings),
      expected = structuralCuts(supports, false).cuts;
    must(sig(cuts.map(sig)) === sig(expected.map(sig)));
    must(
      eligible.length <= 64 &&
        eligible.every((x) => text(x.id) && text(x.member)) &&
        new Set(eligible.map((x) => x.id)).size === eligible.length,
    );
    const matches = eligible.flatMap((choice) =>
      cuts.flatMap((cut, i) =>
        cut.length === 1 && cut[0] === choice.member ? [{ choice, i }] : [],
      ),
    );
    if (matches.length !== 1) return close(null);
    const fact = "mounted-chat/durable-visible-answer-on-state@" + pins.observationSha256;
    const bindings = supports.map((members, j) => {
      const ref = "/knownSupports/" + j;
      const sources = members.map((member) => {
        const locators = resolved.get(member);
        must(locators);
        return locators;
      });
      const receipt = sha(JSON.stringify([fact, pins.reportSha256, ref, members, sources]));
      const support: Support = { fact, members, receipt };
      return { ref, support };
    });
    const input: DecisionInput = {
      seed: pins.reportSha256,
      state: pins.readySha256,
      step: 0,
      remaining: 1,
      menu: matches.map(({ choice }) => ({
        id: choice.id,
        group: "inspect",
        safe: true,
        cost: 1,
        observes: fact,
      })),
      history: [],
      witnesses: [],
      supports: bindings.map((b) => b.support),
    };
    const { ranks, chosen } = rankForward(input);
    const selected = matches.find(({ choice }) => choice.id === chosen);
    const [top] = ranks;
    must(
      selected &&
        ranks.length === 1 &&
        top?.id === chosen &&
        top.alternatives === supports.length &&
        top.knownCutWidth === 1,
    );
    const atom = selected.choice.member;
    must(supports.every((s) => s.includes(atom)));
    const supportRefs = bindings.map((b) => b.ref);
    return close(
      Object.freeze({
        cut: atom,
        choice: chosen,
        cutRef: "/structure/cuts/" + selected.i,
        supportRefs: Object.freeze(supportRefs),
        witnessRef: "/witnesses/" + esc(atom),
        sources: Object.freeze(strings(obj(witnesses[atom]).sources)),
        report: pins.reportSha256,
        ready: pins.readySha256,
        observation: pins.observationSha256,
        control,
      }),
      { supportRefs, witnessSources: Object.fromEntries(resolved), input, ranks, winner: chosen },
    );
  } catch {
    return close(null);
  }
}

export type HeldCloseEvidence = Readonly<{
  ready: string;
  report: string;
  observation: string;
  control: CBinding;
  visibleEvent: string;
  durableEvent: string;
}>;

export function continueAfterVerifiedC<T = never>(
  value: unknown,
  held: HeldCloseEvidence,
  independent?: (nomination: Nomination) => T | undefined,
):
  | Readonly<{ decision: "INSPECTED_CLOSE"; admittedMenu: readonly []; nomination: Nomination }>
  | Readonly<{ decision: "SEPARATE_HANDOFF"; nomination: Nomination; prepared: T }> {
  const n = obj(value),
    c = obj(n.control),
    known = held.control;
  const exact = (x: Obj, keys: readonly string[]) =>
    Object.keys(x).length === keys.length && keys.every((k) => Object.hasOwn(x, k));
  must(
    exact(n, [
      "cut",
      "choice",
      "cutRef",
      "supportRefs",
      "witnessRef",
      "sources",
      "report",
      "ready",
      "observation",
      "control",
    ]),
  );
  const fields = [
    "attempt",
    "revision",
    "session",
    "key",
    "run",
    "rpc",
    "epoch",
    "event",
    "command",
    "pid",
    "birth",
    "source",
    "generation",
    "mainFile",
    "fsid",
  ] as const;
  must(
    exact(c, fields) &&
      fields.every(
        (k) =>
          c[k] === known[k] &&
          (k === "pid" || k === "epoch"
            ? Number.isSafeInteger(c[k]) && Number(c[k]) > 0
            : text(c[k])),
      ) &&
      /^[a-f0-9]{40}$/.test(known.revision) &&
      /^[1-9][0-9]*$/.test(known.birth) &&
      /^\d+:[1-9]\d*$/.test(known.mainFile) &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(known.fsid) &&
      known.event === held.visibleEvent &&
      known.event === held.durableEvent,
  );
  must(
    digest(held.ready) &&
      n.ready === held.ready &&
      digest(held.report) &&
      n.report === held.report &&
      digest(held.observation) &&
      n.observation === held.observation,
  );
  const cut = text(n.cut),
    choice = text(n.choice),
    cutRef = text(n.cutRef),
    witnessRef = text(n.witnessRef);
  const supportRefs = strings(n.supportRefs),
    sources = strings(n.sources);
  must(
    /^\/structure\/cuts\/(?:0|[1-9][0-9]*)$/.test(cutRef) &&
      witnessRef === "/witnesses/" + esc(cut) &&
      supportRefs.length <= 24 &&
      supportRefs.every((x) => /^\/knownSupports\/(?:0|[1-9][0-9]*)$/.test(x)) &&
      sources.every((x) =>
        /^(?:live-ready|observation|store-live|storage|writer-arm)\.json#\/[!-~]+$/.test(x),
      ),
  );
  const nomination = Object.freeze({
    cut,
    choice,
    cutRef,
    witnessRef,
    supportRefs: Object.freeze(supportRefs),
    sources: Object.freeze(sources),
    report: held.report,
    ready: held.ready,
    observation: held.observation,
    control: Object.freeze({ ...known }),
  });
  const prepared = independent?.(nomination);
  return prepared === undefined
    ? Object.freeze({
        decision: "INSPECTED_CLOSE" as const,
        admittedMenu: Object.freeze([] as const),
        nomination,
      })
    : Object.freeze({ decision: "SEPARATE_HANDOFF" as const, nomination, prepared });
}

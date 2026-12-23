import "./test-helpers.mocks.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { beforeEach, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import { recoverTerminalReply } from "../../packages/gateway-client/src/run-recovery-text.js";
import { rankForward } from "../../scripts/qa/chaos-claw/lineage-planner.js";
import {
  acquireGatewayTestWebSocket,
  closeGatewayTestWebSocket,
} from "../../test/helpers/gateway-websocket.js";
import {
  markCommandReplyForDelivery,
  setReplyPayloadMetadata,
} from "../auto-reply/reply-payload.js";
import { withFullRuntimeReplyConfig } from "../auto-reply/reply/get-reply-fast-path.js";
import { readSessionTranscriptContextMessages } from "../config/sessions/session-accessor.sqlite-model-context.js";
import {
  inspectTranscriptEventsSync,
  readTranscriptEventId,
  readTranscriptEventMessage,
} from "../config/sessions/session-accessor.sqlite-read.js";
import {
  getActiveGatewayRootWorkCount,
  getActiveGatewayRootWorkHolders,
} from "../process/gateway-work-admission.js";
import { extractFirstTextBlock } from "../shared/chat-message-content.js";
import { loadGatewaySessionEntryReadOnlyAsync } from "./session-utils-store.js";
import {
  connectReq,
  trackConnectChallengeNonce,
  dispatchInboundMessageMock,
  installGatewayTestHooks,
  onceMessage,
  rpcReq,
} from "./test-helpers.js";
import { installConnectedControlUiServerSuite } from "./test-with-server.js";

installGatewayTestHooks({ scope: "suite" });
let ws: WebSocket;
let replyPort: number;
installConnectedControlUiServerSuite((started) => {
  ws = started.ws;
  replyPort = started.port;
});

const roleAndText = (messages: Iterable<{ role: string }>) =>
  Array.from(messages, (message) => ({ role: message.role, text: extractFirstTextBlock(message) }));

beforeEach(() => dispatchInboundMessageMock.mockReset());

test.each([
  ["pure", "/status", "Status: idle.", false],
  ["mixed", "/status plugins", "Plugin status: ready.", true],
] as const)(
  "chat command transcript context: %s retains visible history and correct model context",
  async (kind, input, reply, contextual) => {
    const sessionKey = `agent:main:command-context-${kind}`;
    const runId = `command-context-${kind}`;
    try {
      const created = await rpcReq(ws, "sessions.create", { key: sessionKey, agentId: "main" });
      expect(created, JSON.stringify(created)).toMatchObject({ ok: true });
      dispatchInboundMessageMock.mockImplementationOnce(async ({ dispatcher }) => {
        const finalPayload = { text: reply };
        const marked = kind === "pure" ? finalPayload : { text: reply };
        setReplyPayloadMetadata(marked, { contextFreeCommand: true });
        markCommandReplyForDelivery(marked);
        if (kind === "mixed") {
          dispatcher.sendBlockReply(marked);
        }
        const queuedFinal = dispatcher.sendFinalReply(finalPayload);
        dispatcher.markComplete();
        await dispatcher.waitForIdle();
        return { queuedFinal, counts: dispatcher.getQueuedCounts() };
      });

      const finalPromise = onceMessage(
        ws,
        (event) =>
          event.type === "event" &&
          event.event === "chat" &&
          event.payload?.state === "final" &&
          event.payload?.runId === runId,
        10_000,
      );
      const [sent, final] = await Promise.all([
        rpcReq(ws, "chat.send", {
          sessionKey,
          message: input,
          idempotencyKey: runId,
        }),
        finalPromise,
      ]);
      expect(sent.ok, JSON.stringify(sent)).toBe(true);
      expect(extractFirstTextBlock(final.payload?.message)).toBe(reply);

      const history = await rpcReq<{ messages: Array<{ role: string }> }>(ws, "chat.history", {
        sessionKey,
      });
      expect(history.ok, JSON.stringify(history)).toBe(true);
      const exchange = [
        { role: "user", text: input },
        { role: "assistant", text: reply },
      ];
      expect(roleAndText(history.payload?.messages ?? [])).toEqual(exchange);
      const { agentId, canonicalKey, entry, storePath } =
        await loadGatewaySessionEntryReadOnlyAsync(sessionKey);
      assert(entry, `chat.send must create ${sessionKey}`);
      const modelContext = readSessionTranscriptContextMessages(
        { agentId, sessionId: entry.sessionId, sessionKey: canonicalKey, storePath },
        roleAndText,
      );
      expect(modelContext).toEqual(contextual ? exchange : []);
    } catch (error) {
      console.error("[chat-command-context] before cleanup", error);
      throw error;
    } finally {
      await vi.waitFor(() =>
        expect(getActiveGatewayRootWorkCount(), getActiveGatewayRootWorkHolders().join(", ")).toBe(
          0,
        ),
      );
      dispatchInboundMessageMock.mockReset();
    }
  },
);

test.runIf(Boolean(process.env.CC_REPLY_REPORT))(
  "recovers two byte-identical command replies by committed ID after a clean reconnect",
  { timeout: 90_000, retry: 0 },
  async ({ signal }) => {
    const aliases = ["A", "B"] as const;
    type Alias = (typeof aliases)[number];
    const seed = "cc-reply-identity-v1";
    const hash = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
    const same = (a: unknown, b: string) =>
      typeof a === "string" && Buffer.from(a, "utf8").equals(Buffer.from(b, "utf8"));
    const id = (value: unknown) => {
      assert(typeof value === "string" && value.length > 0, "missing identity");
      return value;
    };
    const plain = (message: unknown) => {
      const m = asRecord(message);
      const content = m.content;
      if (typeof content === "string") {
        return content;
      }
      if (Array.isArray(content) && content.length === 1 && asRecord(content[0]).type === "text") {
        const text = asRecord(content[0]).text;
        return typeof text === "string" ? text : undefined;
      }
      return undefined;
    };
    type ControlStage =
      | "send_ack"
      | "wire_final"
      | "sqlite_census"
      | "user_binding"
      | "assistant_binding"
      | "final_id"
      | "final_bytes";
    type ControlMatch =
      | "ackObserved"
      | "ackOk"
      | "ackRunMatched"
      | "ackStarted"
      | "wireFinalMatched"
      | "rowCountMatched"
      | "prefixMatched"
      | "uniqueIdsMatched"
      | "userRoleMatched"
      | "userKeyMatched"
      | "userTextMatched"
      | "assistantRoleMatched"
      | "assistantKeyMatched"
      | "assistantTextMatched"
      | "finalRoleMatched"
      | "finalIdPresent"
      | "finalIdMatched"
      | "finalTextPresent"
      | "finalBytesMatched"
      | "pairBytesMatched"
      | "twoDispatchesMatched";
    type ControlDiagnostic = {
      alias: Alias;
      firstMissing: ControlStage | null;
      rowCount?: number;
      matches: Partial<Record<ControlMatch, boolean>>;
    };
    type Selection = { complete: boolean; ids: string[]; bytes: boolean; rowBytes: boolean };
    const judge = (expected: string, x: Selection) =>
      !x.complete
        ? "inconclusive"
        : x.ids.length === 1 && x.ids[0] === expected && x.bytes && x.rowBytes
          ? "exact"
          : "mismatch";
    const report = {
      version: 2,
      controlDiagnostics: [] as ControlDiagnostic[],
      seed,
      stage: "setup",
      disposition: "inconclusive",
      fresh: {} as Record<string, string>,
      controls: [] as string[],
      order: [] as Alias[],
      observations: {} as Partial<Record<Alias, Selection>>,
      terminal: {} as Partial<
        Record<
          Alias,
          {
            wait: string;
            pages: number;
            result: string;
            outputHash: string | null;
            rowHashes: Array<string | null>;
          }
        >
      >,
      clean: {} as Partial<
        Record<Alias, { final: string; row: string; bytes: string; rowBytes: string }>
      >,
      normalCloses: 0,
      released: false,
      drained: false,
      cleanupErrors: 0,
      connected: false,
      calibrated: false,
      winner: "none",
    };
    type LoneRow = {
      role?: "user" | "assistant" | "other";
      userKeyMatched?: boolean;
      assistantKeyMatched?: boolean;
    };
    type DrainCensus = {
      rowCount: number;
      prefixMatched: boolean;
      uniqueIdsMatched: boolean;
      loneNewRow?: LoneRow;
      keyedUserPresent?: boolean;
      keyedAssistantPresent?: boolean;
    };
    type IncompleteDetails = {
      loneNewRow?: LoneRow;
      wireIdentityHeadingMatched?: boolean;
      wireWebchatChannelMatched?: boolean;
      dispatchCommandRunMatched?: boolean;
      physicalBindingUnchanged?: boolean;
      postDrain?: DrainCensus;
    };
    const details: IncompleteDetails = {};
    let observeDispatch: ((command: unknown, key: unknown, run: unknown) => void) | undefined;
    let describeFailure: (() => Promise<void>) | undefined;
    let censusAfterDrain: (() => DrainCensus) | undefined;
    const owned: WebSocket[] = [];
    const closed = new Set<WebSocket>();
    const deadline = () => AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    const rpc = async (
      socket: WebSocket,
      method: string,
      params: unknown,
      requestSignal = deadline(),
    ) => {
      const response = await rpcReq(socket, method, params, requestSignal);
      assert(response.ok && response.payload, "RPC evidence unavailable");
      return response.payload;
    };
    const open = async () => {
      const socket = new WebSocket(`ws://127.0.0.1:${replyPort}`);
      owned.push(socket);
      trackConnectChallengeNonce(socket);
      await acquireGatewayTestWebSocket(socket, 8_000);
      const res = await connectReq(socket, { prePairDevice: false, timeoutMs: 8_000 });
      const hello = asRecord(res.payload);
      const server = asRecord(hello.server);
      assert(res.ok && hello.type === "hello-ok" && asRecord(hello.auth).role === "operator");
      const self = await rpc(socket, "users.self", {});
      return {
        socket,
        principal: id(asRecord(self.profile).id),
        boot: id(server.bootId),
        connection: id(server.connId),
      };
    };
    const closeNormally = async (socket: WebSocket) => {
      assert(socket.readyState === WebSocket.OPEN, "unexpected close");
      const closing = once(socket, "close", { signal: AbortSignal.timeout(5_000) });
      socket.close(1000);
      const [code] = await closing;
      assert(code === 1000 && Number(socket.readyState) === WebSocket.CLOSED, "unclean close");
      closed.add(socket);
      report.normalCloses++;
    };
    const output = process.env.CC_REPLY_REPORT;
    let publishedTo: string | undefined;
    if (output) {
      assert(isAbsolute(output), "report must be outside checkout");
      const directory = await realpath(dirname(output));
      publishedTo = join(directory, basename(output));
      const rel = relative(await realpath(process.cwd()), publishedTo);
      assert(rel.startsWith("../") || rel === "..", "report must be outside checkout");
    }
    try {
      report.fresh.home = hash(await realpath(id(process.env.OPENCLAW_STATE_DIR)));
      // Match the Gateway mock-ownership fixture: register its projected dispatcher
      // before loading the helper that also imports the production chat-send consumer.
      // This checks the test seam without invoking it or manufacturing a reply.
      const bound = await import("../auto-reply/dispatch.js");
      const actual = await vi.importActual<typeof import("../auto-reply/dispatch.js")>(
        "../auto-reply/dispatch.js",
      );
      assert.notStrictEqual(
        bound.dispatchInboundMessageWithProjectedDispatcher,
        actual.dispatchInboundMessageWithProjectedDispatcher,
        "projected dispatch test seam is not installed",
      );
      const { loadRealChatDispatch } =
        await import("./server-methods/chat-send-authority.test-support.js");
      const dispatch = await loadRealChatDispatch();
      dispatchInboundMessageMock.mockImplementation((params: unknown) => {
        const input = params as Parameters<typeof dispatch>[0];
        observeDispatch?.(input.ctx?.CommandBody, input.ctx?.SessionKey, input.replyOptions?.runId);
        return dispatch({ ...input, cfg: withFullRuntimeReplyConfig(input.cfg) });
      });
      const first = await open();
      report.fresh.boot = hash(first.boot);
      report.fresh.first = hash(first.connection);
      const sessionKey = `agent:main:command-recovery-${randomUUID()}`;
      const runs = { A: randomUUID(), B: randomUUID() };
      assert(runs.A !== runs.B);
      await rpc(first.socket, "sessions.create", { key: sessionKey, agentId: "main" });
      const entry = await loadGatewaySessionEntryReadOnlyAsync(sessionKey);
      const scope = {
        agentId: entry.agentId,
        sessionKey: entry.canonicalKey,
        sessionId: id(entry.entry?.sessionId),
      };
      assert(scope.sessionKey === sessionKey && scope.agentId === "main");
      Object.assign(report.fresh, {
        key: hash(sessionKey),
        physical: hash(scope.sessionId),
        runA: hash(runs.A),
        runB: hash(runs.B),
      });
      const census = (noteWindowKey?: (key: string | null) => void) => {
        const snapshot = inspectTranscriptEventsSync({ ...scope, storePath: entry.storePath });
        noteWindowKey?.(snapshot.snapshot.sessionKey);
        return snapshot.events.flatMap((event) => {
          const m = readTranscriptEventMessage(event);
          return m
            ? [
                {
                  id: id(readTranscriptEventId(event)),
                  role: m.role,
                  key: m.idempotencyKey,
                  text: plain(m),
                  fingerprint: hash(JSON.stringify(event)),
                },
              ]
            : [];
        });
      };
      assert(census().length === 0, "nonempty initial session");
      const oracle: Array<{ user: string; answer: string; text: string }> = [];
      let prefix: string[] = [];
      for (const label of aliases) {
        report.stage = `control-${label}`;
        const runId = runs[label];
        let sawDispatch: boolean | undefined = false;
        if (publishedTo) {
          observeDispatch = (command, key, run) => {
            if (command === "/whoami" && key === sessionKey && run === runId) {
              sawDispatch = true;
            } else if (
              sawDispatch !== true &&
              !(typeof command === "string" && command !== "/whoami") &&
              !(typeof key === "string" && key !== sessionKey) &&
              !(typeof run === "string" && run !== runId)
            ) {
              sawDispatch = undefined;
            }
          };
        }
        const finalPromise = onceMessage(
          first.socket,
          (e) =>
            e.type === "event" &&
            e.event === "chat" &&
            e.payload?.state === "final" &&
            e.payload?.runId === runId &&
            e.payload?.sessionKey === sessionKey,
          deadline(),
        );
        const diagnostic: ControlDiagnostic = { alias: label, firstMissing: null, matches: {} };
        report.controlDiagnostics.push(diagnostic);
        const m = diagnostic.matches;
        const requireWitness = (stage: ControlStage, ok: boolean) => {
          if (!ok && diagnostic.firstMissing === null) {
            diagnostic.firstMissing = stage;
          }
        };
        // Physical observations run concurrently under their original deadlines. Do
        // not lose a delivered final on ACK failure, or a good ACK on final timeout.
        const [wire, ack] = await Promise.allSettled([
          finalPromise,
          rpcReq(
            first.socket,
            "chat.send",
            { sessionKey, message: "/whoami", idempotencyKey: runId },
            deadline(),
          ),
        ]);
        m.ackObserved = ack.status === "fulfilled";
        if (ack.status === "fulfilled") {
          const payload = asRecord(ack.value.payload);
          m.ackOk = ack.value.ok === true;
          m.ackRunMatched = payload.runId === runId;
          m.ackStarted = payload.status === "started";
        }
        requireWitness(
          "send_ack",
          m.ackOk === true && m.ackRunMatched === true && m.ackStarted === true,
        );
        m.wireFinalMatched = wire.status === "fulfilled";
        requireWitness("wire_final", m.wireFinalMatched);

        // This single read is diagnostic even when a wire witness is missing;
        // no row found here can replace an ACK or a final.
        let rows: ReturnType<typeof census> | undefined;
        let windowKey: string | null | undefined;
        try {
          rows = census((key) => {
            windowKey = key;
          });
        } catch {
          requireWitness("sqlite_census", false);
        }
        if (rows) {
          diagnostic.rowCount = Math.min(255, rows.length);
          m.rowCountMatched = rows.length === prefix.length + 2;
          m.prefixMatched = prefix.every((v, i) => rows?.[i]?.fingerprint === v);
          m.uniqueIdsMatched = new Set(rows.map((r) => r.id)).size === rows.length;
          requireWitness(
            "sqlite_census",
            m.rowCountMatched && m.prefixMatched && m.uniqueIdsMatched,
          );
        }
        // Do not attach identities by position if the supposed two-row append is ambiguous.
        const bound =
          m.rowCountMatched && m.prefixMatched && m.uniqueIdsMatched ? rows?.slice(-2) : undefined;
        const u = bound?.[0],
          a = bound?.[1];
        if (u && a) {
          m.userRoleMatched = u.role === "user";
          m.userKeyMatched = u.key === `${runId}:user`;
          m.userTextMatched = u.text === "/whoami";
          requireWitness(
            "user_binding",
            m.userRoleMatched && m.userKeyMatched && m.userTextMatched,
          );
          m.assistantRoleMatched = a.role === "assistant";
          m.assistantKeyMatched = a.key === runId;
          m.assistantTextMatched = typeof a.text === "string" && a.text.startsWith("🧭 Identity");
          requireWitness(
            "assistant_binding",
            m.assistantRoleMatched && m.assistantKeyMatched && m.assistantTextMatched,
          );
        }
        const delivered =
          wire.status === "fulfilled" ? asRecord(wire.value.payload?.message) : undefined;
        const deliveredId = asRecord(delivered?.__openclaw).id;
        const text = plain(delivered);
        if (delivered) {
          m.finalRoleMatched = delivered.role === "assistant";
          m.finalIdPresent = typeof deliveredId === "string" && deliveredId.length > 0;
          m.finalTextPresent = typeof text === "string";
          if (a) {
            m.finalIdMatched = m.finalIdPresent && deliveredId === a.id;
            requireWitness("final_id", m.finalRoleMatched && m.finalIdMatched);
            if (typeof a.text === "string") {
              m.finalBytesMatched = typeof text === "string" && same(text, a.text);
              requireWitness("final_bytes", m.finalBytesMatched);
            }
          }
        }
        observeDispatch = undefined;
        if (publishedTo) {
          // Keep this control's pre-send prefix, not the later prefix used by B.
          const prior = prefix;
          const summarize = (sample: ReturnType<typeof census>): DrainCensus => {
            const prefixMatched = prior.every(
              (fingerprint, i) => sample[i]?.fingerprint === fingerprint,
            );
            const uniqueIdsMatched = new Set(sample.map((r) => r.id)).size === sample.length;
            const out: DrainCensus = {
              rowCount: Math.min(255, sample.length),
              prefixMatched,
              uniqueIdsMatched,
            };
            if (sample.length < prior.length || !prefixMatched || !uniqueIdsMatched) {
              return out;
            }
            const suffix = sample.slice(prior.length);
            // Do not treat an unreadable role/key as a measured negative.
            const hasKeyed = (role: string, key: string) => {
              if (suffix.some((r) => r.role === role && r.key === key)) {
                return true;
              }
              if (
                suffix.some(
                  (r) =>
                    !(typeof r.role === "string" && r.role !== role) &&
                    !(typeof r.key === "string" && r.key !== key) &&
                    (typeof r.role !== "string" || typeof r.key !== "string"),
                )
              ) {
                return undefined;
              }
              return false;
            };
            const userPresent = hasKeyed("user", `${runId}:user`),
              assistantPresent = hasKeyed("assistant", runId);
            if (userPresent !== undefined) {
              out.keyedUserPresent = userPresent;
            }
            if (assistantPresent !== undefined) {
              out.keyedAssistantPresent = assistantPresent;
            }
            if (suffix.length === 1) {
              const { role, key } = suffix[0]!;
              const lone: LoneRow = {};
              if (typeof role === "string" && role.length > 0) {
                lone.role = role === "user" || role === "assistant" ? role : "other";
              }
              if (typeof key === "string") {
                lone.userKeyMatched = key === `${runId}:user`;
                lone.assistantKeyMatched = key === runId;
              }
              out.loneNewRow = lone;
            }
            return out;
          };
          describeFailure = async () => {
            const lone = rows && summarize(rows).loneNewRow;
            if (lone) {
              details.loneNewRow = lone;
            }
            if (typeof text === "string") {
              const lines = text.split(/\r?\n/u);
              details.wireIdentityHeadingMatched = lines[0] === "🧭 Identity";
              details.wireWebchatChannelMatched = lines.includes("Channel: webchat");
            }
            if (sawDispatch !== undefined) {
              details.dispatchCommandRunMatched = sawDispatch;
            }
            censusAfterDrain = () => summarize(census());
            if (!signal.aborted) {
              const current = await loadGatewaySessionEntryReadOnlyAsync(sessionKey);
              if (
                windowKey &&
                current.agentId &&
                current.canonicalKey &&
                current.storePath &&
                current.entry?.sessionId
              ) {
                details.physicalBindingUnchanged =
                  windowKey === scope.sessionKey &&
                  current.agentId === scope.agentId &&
                  current.canonicalKey === scope.sessionKey &&
                  current.storePath === entry.storePath &&
                  current.entry.sessionId === scope.sessionId;
              }
            }
          };
        }
        if (diagnostic.firstMissing !== null) {
          report.stage = diagnostic.firstMissing;
          assert.fail("incomplete command control");
        }
        assert(
          rows &&
            u &&
            a &&
            typeof a.text === "string" &&
            typeof deliveredId === "string" &&
            typeof text === "string",
        );
        oracle.push({ user: u.id, answer: a.id, text: a.text });
        report.clean[label] = {
          final: hash(deliveredId),
          row: hash(a.id),
          bytes: hash(text),
          rowBytes: hash(a.text),
        };
        report.fresh[`user${label}`] = hash(u.id);
        report.fresh[`answer${label}`] = hash(a.id);
        prefix = rows.map((r) => r.fingerprint);
      }
      const [older, newer] = oracle;
      assert(older && newer && oracle.length === 2, "missing committed reply");
      const committed = { A: older, B: newer };
      const pairDiagnostic = report.controlDiagnostics[1];
      assert(pairDiagnostic, "missing second command control");
      pairDiagnostic.matches.pairBytesMatched = same(committed.A.text, committed.B.text);
      pairDiagnostic.matches.twoDispatchesMatched =
        dispatchInboundMessageMock.mock.calls.length === 2;
      pairDiagnostic.firstMissing = !pairDiagnostic.matches.pairBytesMatched
        ? "final_bytes"
        : !pairDiagnostic.matches.twoDispatchesMatched
          ? "assistant_binding"
          : null;
      if (pairDiagnostic.firstMissing !== null) {
        report.stage = pairDiagnostic.firstMissing;
      }
      assert(
        pairDiagnostic.matches.pairBytesMatched && pairDiagnostic.matches.twoDispatchesMatched,
      );
      report.calibrated = true;
      report.stage = "reconnect";
      await closeNormally(first.socket);
      const second = await open();
      assert(
        second.connection !== first.connection &&
          second.boot === first.boot &&
          second.principal === first.principal,
      );
      report.fresh.second = hash(second.connection);
      const fullPage = (page: Record<string, unknown>) => {
        const rows = Array.isArray(page.messages) ? page.messages.map(asRecord) : [];
        return (
          page.sessionKey === sessionKey &&
          page.sessionId === scope.sessionId &&
          page.hasMore !== true &&
          rows.length === 4 &&
          aliases.every((label, i) => {
            const u = rows[2 * i],
              a = rows[2 * i + 1];
            if (!u || !a) {
              return false;
            }
            const um = asRecord(u.__openclaw),
              am = asRecord(a.__openclaw);
            return (
              u.role === "user" &&
              um.id === committed[label].user &&
              um.idempotencyKey === `${runs[label]}:user` &&
              a.role === "assistant" &&
              am.id === committed[label].answer &&
              am.truncated !== true &&
              same(plain(a), committed[label].text)
            );
          })
        );
      };
      assert(
        fullPage(
          await rpc(second.socket, "chat.history", {
            sessionKey,
            agentId: scope.agentId,
            limit: 200,
          }),
        ),
      );
      report.connected = true;
      const menu = ["older-first", "newer-first"].map((action) => ({
        id: action,
        group: "read",
        safe: true,
        cost: 1,
      }));
      const decision = rankForward({
        seed,
        step: 0,
        state: "reconnected",
        remaining: 2,
        menu,
        history: [],
        witnesses: [],
        supports: [],
      });
      report.winner = decision.chosen;
      assert(menu.some((offer) => offer.id === report.winner));
      report.order = decision.chosen === "older-first" ? ["A", "B"] : ["B", "A"];
      const reference = (label: Alias): Selection => {
        const c = report.clean[label]!;
        return { complete: true, ids: [c.final], bytes: c.bytes === c.rowBytes, rowBytes: true };
      };
      const a = reference("A"),
        b = reference("B");
      const A = report.clean.A!.row,
        B = report.clean.B!.row;
      assert(A !== B && judge(A, a) === "exact" && judge(B, b) === "exact");
      assert(
        judge(A, { ...a, ids: b.ids }) === "mismatch" &&
          judge(B, { ...b, ids: a.ids }) === "mismatch",
      );
      assert(judge(A, { ...a, ids: b.ids }) === "mismatch" && judge(B, b) === "exact");
      assert(judge(B, { ...b, complete: false }) === "inconclusive");
      report.controls = ["swapped", "reused-newer", "missing-witness"];
      for (const label of report.order) {
        report.stage = `inspect-${label}`;
        const expected = committed[label];
        const runId = runs[label];
        const wait = await rpc(second.socket, "agent.wait", { runId, timeoutMs: 5_000 });
        assert(wait.runId === runId && wait.status === "ok", "missing terminal wait");
        const x: Selection = { complete: true, ids: [], bytes: false, rowBytes: true };
        let pages = 0;
        const rowHashes: Array<string | null> = [];
        const result = await recoverTerminalReply({
          scope,
          runId,
          result: wait,
          signal: deadline(),
          request: async (method, params, requestSignal) => {
            assert(
              (method === "chat.history" || method === "chat.message.get") &&
                params.sessionKey === sessionKey &&
                params.agentId === scope.agentId,
            );
            const response = await rpc(second.socket, method, params, requestSignal);
            if (method === "chat.history") {
              pages++;
              x.complete &&= fullPage(response);
            }
            return response;
          },
          onMessage: (m) => {
            const selected = asRecord(m.__openclaw).id;
            x.ids.push(
              m.role !== "assistant"
                ? "other-role"
                : typeof selected === "string" && selected
                  ? hash(selected)
                  : "no-id",
            );
            const returnedText = plain(m);
            rowHashes.push(returnedText === undefined ? null : hash(returnedText));
            x.rowBytes &&= same(returnedText, expected.text);
          },
        });
        x.complete &&=
          result.unavailable !== "history-request-failed" &&
          result.unavailable !== "session-changed";
        x.bytes = same(result.outputText, expected.text);
        report.terminal[label] = {
          wait: "ok",
          pages,
          rowHashes,
          outputHash: typeof result.outputText === "string" ? hash(result.outputText) : null,
          result:
            result.unavailable === "reply-not-found"
              ? "not-found"
              : result.unavailable
                ? "unavailable"
                : typeof result.outputText === "string"
                  ? "output"
                  : "no-output",
        };
        report.observations[label] = x;
      }
      const outcomes = aliases.map((k) => judge(report.clean[k]!.row, report.observations[k]!));
      report.disposition = outcomes.includes("inconclusive")
        ? "inconclusive"
        : outcomes.includes("mismatch")
          ? "mismatch"
          : "exact";
      report.stage = "observed";
    } catch {
      report.disposition = "inconclusive";
      if (
        publishedTo &&
        !report.calibrated &&
        report.controlDiagnostics.some((d) => d.firstMissing !== null)
      ) {
        try {
          await describeFailure?.();
        } catch {
          /* Missing diagnostic fields are unknown. */
        }
      }
    } finally {
      for (const socket of owned.filter((s) => !closed.has(s))) {
        try {
          await closeNormally(socket);
        } catch {
          report.disposition = "inconclusive";
          report.stage = "cleanup";
          try {
            await closeGatewayTestWebSocket(socket);
          } catch {
            report.cleanupErrors++;
          }
        }
      }
      report.released = owned.length === 2 && closed.size === 2;
      try {
        await vi.waitFor(() => assert(getActiveGatewayRootWorkCount() === 0), { timeout: 5_000 });
        report.drained = true;
      } catch {
        report.stage = "cleanup";
        report.disposition = "inconclusive";
      } finally {
        dispatchInboundMessageMock.mockReset();
      }
      if (!report.released || !report.drained || report.cleanupErrors) {
        report.disposition = "inconclusive";
      }
      if (publishedTo) {
        const missing = report.controlDiagnostics.find((d) => d.firstMissing !== null);
        // Retain the missing witness before the case's final assertion. This
        // short record is not a recovery result, even if cleanup was clean.
        if (
          missing &&
          !report.calibrated &&
          report.drained &&
          !signal.aborted &&
          censusAfterDrain
        ) {
          try {
            details.postDrain = censusAfterDrain();
          } catch {
            /* No second attempt and no credit. */
          }
        }
        const outputRecord =
          missing && !report.calibrated
            ? {
                version: 3,
                kind: "incomplete_control" as const,
                disposition: "inconclusive" as const,
                verified: false,
                replayEligible: false,
                diagnostic: { ...missing, ...details },
                cleanup: {
                  allOwnedClosedNormally: owned.length > 0 && closed.size === owned.length,
                  drained: report.drained,
                  failed: report.stage === "cleanup" || report.cleanupErrors !== 0,
                },
              }
            : report;
        await writeFile(publishedTo, JSON.stringify(outputRecord) + "\n", {
          flag: "wx",
          mode: 0o600,
        });
      }
    }
    const missingReply = aliases.some((key) => report.terminal[key]?.result === "not-found");
    expect(
      report.disposition,
      missingReply && report.stage === "observed"
        ? "Reply recovery requires a command run ID or a matching assistant receipt (#228572)"
        : report.stage,
    ).toBe("exact");
  },
);

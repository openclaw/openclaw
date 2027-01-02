import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readFile, readlink, rename, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { promisify } from "node:util";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { GatewayClient } from "openclaw/plugin-sdk/gateway-runtime";
import { writeGatewayRestartIntentSync } from "openclaw/plugin-sdk/qa-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it } from "vitest";
import { closeQaHttpServer } from "./bus-server.js";
import { createQaGatewayChild, type QaGatewayChild } from "./gateway-child.js";
import { QA_SUBAGENT_TERMINAL_MARKERS } from "./providers/mock-openai/mock-openai-contracts.js";
import { resolveMockSubagentTurn } from "./providers/mock-openai/mock-openai-input.js";
import { startQaMockOpenAiServer } from "./providers/mock-openai/server.js";
import { waitForQaTransportCondition } from "./qa-transport.js";
import {
  readPrivateCompletionRows as rows,
  readPrivateCompletionNativeRuns,
} from "./subagent-private-completion-package.test-support.js";

const exec = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "../../..");
const candidateTarball = process.env.OPENCLAW_CURRENT_PACKAGE_TGZ;
const releasedVersion = "2026.9.4";
const privateMarker = /QA-PARENT-PRIVATE-CHILD[12]|qa-private-result\.png/u;
const ordinaryMarker = QA_SUBAGENT_TERMINAL_MARKERS.visible;
const png =
  "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAALklEQVR4nO3OoQEAAAyDsP7/9HYGJgJNdtuVDQAAAAAAACAHxH8AAAAAAACAHvBX0fhq85dN7QAAAABJRU5ErkJggg==";

async function holdProviderRequests(baseUrl: string) {
  let armed = false;
  let childHeld = false;
  let mainHeld = false;
  const child = createDeferred<void>();
  const main = createDeferred<void>();
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks).toString();
      const input: unknown = body ? JSON.parse(body).input : undefined;
      const currentTurn = resolveMockSubagentTurn(
        Array.isArray(input)
          ? input
          : typeof input === "string"
            ? [{ role: "user", content: input }]
            : [],
      );
      const prompt = currentTurn?.text ?? "";
      const closed = new Promise<void>((resolve) => {
        res.once("close", resolve);
      });
      if (armed && currentTurn?.kind === "worker" && currentTurn.privateWorker === "first") {
        childHeld = true;
        await Promise.race([child.promise, closed]);
      } else if (armed && prompt.includes("QA PACKAGE MAIN HOLD")) {
        mainHeld = true;
        await Promise.race([main.promise, closed]);
      }
      if (res.destroyed) {
        return;
      }
      const response = await fetch(`${baseUrl}${req.url}`, {
        method: req.method,
        headers: {
          "content-type": "application/json",
          ...(typeof req.headers.session_id === "string"
            ? { session_id: req.headers.session_id }
            : {}),
          ...(typeof req.headers["x-session-affinity"] === "string"
            ? { "x-session-affinity": req.headers["x-session-affinity"] }
            : {}),
        },
        ...(req.method === "POST" ? { body } : {}),
      });
      const bytes = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, {
        "content-type": response.headers.get("content-type") ?? "application/json",
      });
      res.end(bytes);
    })().catch((error: unknown) => {
      res.writeHead(500).end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("provider hold has no port");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    arm: () => {
      armed = true;
    },
    childHeld: () => childHeld,
    mainHeld: () => mainHeld,
    releaseChild: () => child.resolve(),
    release: () => {
      armed = false;
      child.resolve();
      main.resolve();
    },
    stop: () => closeQaHttpServer(server),
  };
}

function requiredSqlValue(row: Record<string, SQLInputValue>, key: string): SQLInputValue {
  const value = row[key];
  if (value === undefined) {
    throw new Error(`missing required SQLite field: ${key}`);
  }
  return value;
}

function requiredSqlText(row: Record<string, SQLInputValue>, key: string): string {
  const value = requiredSqlValue(row, key);
  if (typeof value !== "string") {
    throw new Error(`expected SQLite text field: ${key}`);
  }
  return value;
}

function record(value: unknown): Record<string, unknown> {
  expect(isRecord(value)).toBe(true);
  return value as Record<string, unknown>;
}

async function observeChat(gateway: QaGatewayChild, events: unknown[]) {
  let client!: GatewayClient;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("package observer connection timed out")),
        30_000,
      );
      client = new GatewayClient({
        url: gateway.wsUrl,
        token: gateway.token,
        deviceIdentity: null,
        clientName: "gateway-client",
        mode: "backend",
        scopes: ["operator.admin"],
        onHelloOk: () => {
          clearTimeout(timer);
          resolve();
        },
        onConnectError: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        onEvent: (event) => {
          if (event.event === "chat") {
            events.push(structuredClone(event.payload));
          }
        },
      });
      client.start();
    });
  } catch (error) {
    await client?.stopAndWait();
    throw error;
  }
  return client;
}

describe.skipIf(!candidateTarball)("private completion installed-package compatibility", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it("preserves ordinary state through Doctor upgrade and backup rollback without publishing private replies", async () => {
    const prefix = tempDirs.make("openclaw-private-package-");
    const installedRoot = path.join(prefix, "lib", "node_modules", "openclaw");
    const cli = path.join(installedRoot, "openclaw.mjs");
    const evidenceDir = path.join(repoRoot, ".crabbox", "captures", "issue-27445-package");
    await mkdir(evidenceDir, { recursive: true });
    const candidateSha256 = createHash("sha256")
      .update(await readFile(candidateTarball!))
      .digest("hex");
    const sourceTree = (
      await exec("git", ["rev-parse", "HEAD^{tree}"], { cwd: repoRoot })
    ).stdout.trim();
    const candidateManifest = record(
      JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8")),
    );
    const candidateVersion = candidateManifest.version;
    const candidateSchemaVersions = record(record(candidateManifest.openclaw).schemaVersions);
    const candidateAgentSchemaVersion = candidateSchemaVersions.agent;
    const candidateSharedSchemaVersion = candidateSchemaVersions.state;
    if (
      typeof candidateVersion !== "string" ||
      typeof candidateAgentSchemaVersion !== "number" ||
      !Number.isSafeInteger(candidateAgentSchemaVersion) ||
      typeof candidateSharedSchemaVersion !== "number" ||
      !Number.isSafeInteger(candidateSharedSchemaVersion)
    ) {
      throw new Error(
        "Candidate package must declare its version and agent/shared schema versions",
      );
    }
    const published = JSON.parse(
      (await exec("npm", ["view", `openclaw@${releasedVersion}`, "version", "dist", "--json"]))
        .stdout,
    ) as { version: string; dist: { integrity: string; tarball: string } };
    expect(published.version).toBe(releasedVersion);
    expect(published.dist.integrity).toMatch(/^sha512-/u);
    const phases: Record<string, unknown>[] = [];
    const events: unknown[] = [];
    const privateKickoffs = new Map<unknown, unknown>();
    const mock = await startQaMockOpenAiServer();
    const heldProvider = await holdProviderRequests(mock.baseUrl);
    let owner: ReturnType<typeof createQaGatewayChild> | undefined;
    let observer: GatewayClient | undefined;
    let gateway: QaGatewayChild;
    let agentDb: string;
    let stateDb: string;
    let passed = false;

    async function install(spec: string) {
      await exec("npm", ["install", "-g", "--prefix", prefix, spec, "--no-fund", "--no-audit"], {
        timeout: 300_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      const manifest = JSON.parse(
        await readFile(path.join(installedRoot, "package.json"), "utf8"),
      ) as {
        version: string;
      };
      expect(manifest.version).toBe(
        spec === `openclaw@${releasedVersion}` ? releasedVersion : candidateVersion,
      );
      const version = (
        await exec(process.execPath, [cli, "--version"], { cwd: prefix })
      ).stdout.trim();
      expect(version).toContain(manifest.version);
      return { packageVersion: manifest.version, cliVersion: version };
    }

    async function start() {
      owner = createQaGatewayChild();
      const started = await owner.start({
        repoRoot,
        command: {
          executablePath: process.execPath,
          argsPrefix: [cli],
          cwd: prefix,
          usePackagedPlugins: true,
        },
        providerMode: "mock-openai",
        providerBaseUrl: `${heldProvider.baseUrl}/v1`,
        mockSessionObserverUrl: mock.sessionObserverUrl,
        forcedRuntime: "openclaw",
        transport: { requiredPluginIds: [], createGatewayConfig: () => ({}) },
        transportBaseUrl: "http://127.0.0.1",
        controlUiEnabled: false,
        mutateConfig: (cfg) => ({
          ...cfg,
          agents: { ...cfg.agents, defaults: { ...cfg.agents?.defaults, maxConcurrent: 1 } },
          tools: { ...cfg.tools, deny: [...(cfg.tools?.deny ?? []), "message"] },
          plugins: {
            ...cfg.plugins,
            allow: cfg.plugins?.allow?.filter((id) => id !== "qa-lab" && id !== "memory-core"),
            entries: Object.fromEntries(
              Object.entries(cfg.plugins?.entries ?? {}).filter(
                ([id]) => id !== "qa-lab" && id !== "memory-core",
              ),
            ),
            slots: { ...cfg.plugins?.slots, memory: "none" },
          },
          memory: { ...cfg.memory, search: { ...cfg.memory?.search, enabled: false } },
        }),
      });
      expect(started.runtimeEnv.OPENCLAW_DEV_SOURCE_ROOT).toBeUndefined();
      expect(started.runtimeEnv.OPENCLAW_BUNDLED_PLUGINS_DIR).toBeUndefined();
      observer = await observeChat(started, events);
      return {
        gateway: started,
        agentDb: path.join(
          started.runtimeEnv.OPENCLAW_STATE_DIR!,
          "agents",
          "qa",
          "agent",
          "openclaw-agent.sqlite",
        ),
        stateDb: path.join(started.runtimeEnv.OPENCLAW_STATE_DIR!, "state", "openclaw.sqlite"),
      };
    }

    function nativeRuns(sessionKey: string) {
      return readPrivateCompletionNativeRuns(stateDb, sessionKey);
    }

    async function send(sessionKey: string, message: string) {
      await gateway.call("sessions.create", { key: sessionKey });
      const accepted = record(
        await gateway.call("chat.send", { sessionKey, message, idempotencyKey: randomUUID() }),
      );
      expect(accepted.runId).toBeTruthy();
      return accepted;
    }

    async function history(sessionKey: string) {
      return await gateway.call("chat.history", {
        sessionKey,
        agentId: "qa",
        limit: 100,
        maxChars: 100_000,
      });
    }

    function replies(messages: unknown[]) {
      return messages
        .filter(isRecord)
        .filter((message) => message.role === "assistant")
        .map((message) => ({
          text: message.text,
          content: Array.isArray(message.content)
            ? message.content.filter(
                (block) =>
                  !isRecord(block) ||
                  !["toolCall", "toolcall", "tool_use", "thinking", "reasoning"].includes(
                    String(block.type),
                  ),
              )
            : message.content,
          attachments: message.attachments,
          mediaUrl: message.mediaUrl,
          mediaUrls: message.mediaUrls,
        }));
    }

    function assertPrivateReplies(messages: unknown[]) {
      const rendered = replies(messages);
      expect(
        JSON.stringify(messages.filter(isRecord).map((message) => message.subagentCompletions)),
      ).not.toMatch(privateMarker);
      expect(JSON.stringify(rendered)).not.toMatch(privateMarker);
      expect(JSON.stringify(rendered)).not.toMatch(/\bNO_REPLY\b/u);
      for (const reply of rendered) {
        if (Array.isArray(reply.content)) {
          for (const block of reply.content.map(record)) {
            if (block.type === "subagent_completion") {
              expect(block).toEqual({ type: "subagent_completion" });
            } else {
              expect(["text", "output_text"]).toContain(block.type);
            }
          }
        }
        expect(reply.attachments ?? []).toEqual([]);
        expect(reply.mediaUrl).toBeUndefined();
        expect(reply.mediaUrls ?? []).toEqual([]);
      }
    }

    async function assertPrivateHistory(sessionKey: string) {
      const page = record(await history(sessionKey));
      expect({ queuedCount: 0, ...record(page.pendingInputs) }).toEqual({
        items: [],
        total: 0,
        queuedCount: 0,
      });
      expect(Array.isArray(page.messages)).toBe(true);
      const messages = page.messages as unknown[];
      expect(
        JSON.stringify(messages.filter((message) => isRecord(message) && message.role === "user")),
      ).not.toMatch(privateMarker);
      assertPrivateReplies(messages);
    }

    function capturedReplies(sessionKey: string, since = 0) {
      return events
        .slice(since)
        .filter(isRecord)
        .filter((event) => event.sessionKey === sessionKey)
        .map((event) => event.message);
    }

    async function waitForFinalReply(
      child: ReturnType<typeof nativeRuns>[number],
      since: number,
      answer: RegExp,
    ) {
      expect(child.childSessionKey).toBeTypeOf("string");
      expect(child.runId).toBeTypeOf("string");
      await waitForQaTransportCondition(
        () =>
          events
            .slice(since)
            .some(
              (event) =>
                isRecord(event) &&
                event.sessionKey === child.childSessionKey &&
                event.runId === child.runId &&
                event.state === "final" &&
                answer.test(JSON.stringify(replies([event.message]))),
            ) || undefined,
        30_000,
        100,
      );
    }

    async function requestsCarryingResult(childSessionKey: unknown) {
      if (typeof childSessionKey !== "string" || !childSessionKey) {
        throw new Error("child result has no session key");
      }
      const requests: unknown = await (await fetch(`${mock.baseUrl}/debug/requests`)).json();
      if (!Array.isArray(requests)) {
        throw new Error("mock provider returned no request list");
      }
      return requests
        .map(record)
        .filter((request) =>
          String(request.allInputText).includes(`session_key: ${childSessionKey}`),
        );
    }

    async function countResultReads(childSessionKey: unknown) {
      return (await requestsCarryingResult(childSessionKey)).filter(
        (request) =>
          String(request.prompt).includes(`session_key: ${String(childSessionKey)}`) &&
          !request.toolOutput,
      ).length;
    }

    async function assertEachResultReadOnce(children: ReturnType<typeof nativeRuns>) {
      const reads = await Promise.all(
        children.map((child) => countResultReads(child.childSessionKey)),
      );
      expect(reads).toEqual(children.map(() => 1));
      return reads.length;
    }

    async function privateChain(sessionKey: string) {
      await writeFile(path.join(gateway.workspaceDir, "qa-private-result.png"), png, "base64");
      const eventCursor = events.length;
      const kickoff = await send(
        sessionKey,
        "Subagent terminal reply QA check: private. Review the first child internally, use its result to start a second child, and remain silent after each completion.",
      );
      privateKickoffs.set(sessionKey, kickoff.runId);
      const children = await waitForQaTransportCondition(
        async () => {
          await mock.terminalRequesters.settle(gateway);
          const currentChildren = nativeRuns(sessionKey);
          return currentChildren.length === 2 &&
            currentChildren.every(
              (task) => task.status === "completed" && task.deliveryStatus === "delivered",
            )
            ? currentChildren
            : undefined;
        },
        120_000,
        100,
      );
      const resultsReadOnce = await assertEachResultReadOnce(children);
      expect(
        rows(agentDb, "SELECT * FROM session_pending_inputs WHERE session_key = ?", sessionKey),
      ).toEqual([]);
      const stored = rows(
        stateDb,
        "SELECT payload_json FROM subagent_runs WHERE requester_session_key = ? ORDER BY run_id",
        sessionKey,
      );
      expect(stored.length).toBeGreaterThanOrEqual(2);
      expect(
        stored.every((row) => record(JSON.parse(String(row.payload_json))).parentCompletion),
      ).toBe(true);
      await assertPrivateHistory(sessionKey);
      await waitForQaTransportCondition(
        () =>
          events
            .slice(eventCursor)
            .some(
              (event) =>
                isRecord(event) &&
                event.sessionKey === sessionKey &&
                event.runId === kickoff.runId &&
                event.state === "final" &&
                JSON.stringify(replies([event.message])).includes("Worker started."),
            ) || undefined,
        30_000,
        100,
      );
      for (const child of children) {
        await waitForFinalReply(child, eventCursor, privateMarker);
      }
      assertPrivateReplies(capturedReplies(sessionKey, eventCursor));
      return { sessionKey, children, resultsReadOnce };
    }

    async function ordinaryChild(sessionKey: string, build: "released" | "candidate") {
      const eventCursor = events.length;
      await send(
        sessionKey,
        "Subagent terminal reply QA check: visible. Spawn one native worker, then report its completion to this conversation. Do not use ACP.",
      );
      const child = await waitForQaTransportCondition(
        async () => {
          await mock.terminalRequesters.settle(gateway);
          const currentChild = nativeRuns(sessionKey).find(
            (task) => task.title === "qa-terminal-visible",
          );
          return currentChild?.status === "completed" && currentChild.deliveryStatus === "delivered"
            ? currentChild
            : undefined;
        },
        120_000,
        100,
      );
      await waitForFinalReply(child, eventCursor, new RegExp(ordinaryMarker, "u"));
      if (build === "released") {
        return child;
      }
      await waitForQaTransportCondition(
        async () =>
          JSON.stringify(replies(record(await history(sessionKey)).messages as unknown[])).includes(
            ordinaryMarker,
          ) || undefined,
        30_000,
        100,
      );
      await waitForQaTransportCondition(
        () =>
          events
            .slice(eventCursor)
            .some(
              (event) =>
                isRecord(event) &&
                event.sessionKey === sessionKey &&
                JSON.stringify(replies([event.message])).includes(ordinaryMarker),
            ) || undefined,
        30_000,
        100,
      );
      return child;
    }

    async function runInstalled(args: string[], env = gateway.runtimeEnv) {
      return await exec(process.execPath, [cli, ...args], {
        cwd: prefix,
        env,
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
      });
    }

    function assertSchema(agentVersion: number, sharedVersion: number) {
      expect(rows(agentDb, "PRAGMA user_version")[0]?.user_version).toBe(agentVersion);
      expect(rows(agentDb, "SELECT schema_version FROM schema_meta")[0]?.schema_version).toBe(
        agentVersion,
      );
      expect(rows(stateDb, "PRAGMA user_version")[0]?.user_version).toBe(sharedVersion);
    }

    async function restartState(
      mutate: (context: { stateDir: string; configPath: string }) => Promise<void>,
      waitingInput?: { input_id: SQLInputValue; childSessionKey: string },
    ) {
      await observer?.stopAndWait();
      observer = undefined;
      const originalState = gateway.runtimeEnv.OPENCLAW_STATE_DIR;
      if (waitingInput) {
        const info = record(await gateway.call("system.info", {}));
        expect(info.pid).toBe(gateway.pid);
        expect(
          writeGatewayRestartIntentSync({
            env: gateway.runtimeEnv,
            targetPid: Number(info.pid),
            reason: "qa-package-version-cycle",
            intent: { force: true, waitMs: 0 },
          }),
        ).toBe(true);
      }
      await gateway.restartAfterStateMutation(async (context) => {
        expect(context.stateDir).toBe(originalState);
        if (waitingInput) {
          const { childSessionKey, ...storedInput } = waitingInput;
          const stopped = rows(
            agentDb,
            "SELECT * FROM session_pending_inputs WHERE input_id = ?",
            storedInput.input_id,
          )[0];
          expect(stopped).toEqual(storedInput);
          expect(await countResultReads(childSessionKey)).toBe(0);
          expect(gateway.logs()).toMatch(/received SIGTERM; restarting/u);
          heldProvider.release();
        }
        await mutate(context);
      });
      expect(gateway.runtimeEnv.OPENCLAW_STATE_DIR).toBe(originalState);
      observer = await observeChat(gateway, events);
    }

    try {
      const freshIdentity = await install(candidateTarball!);
      ({ gateway, agentDb, stateDb } = await start());
      const fresh = await privateChain("agent:qa:package-fresh-private");
      phases.push({
        phase: "fresh-candidate",
        ...freshIdentity,
        privateChildren: fresh.children.length,
        resultsReadOnce: fresh.resultsReadOnce,
      });
      await observer?.stopAndWait();
      observer = undefined;
      expect(
        (await owner!.stop({ preserveToDir: path.join(evidenceDir, "fresh") })).errors,
      ).toEqual([]);
      owner = undefined;

      const releasedIdentity = await install(`openclaw@${releasedVersion}`);
      ({ gateway, agentDb, stateDb } = await start());
      const ordinarySession = "agent:qa:package-released-ordinary";
      const ordinary = await ordinaryChild(ordinarySession, "released");
      const originalSession = rows(
        agentDb,
        "SELECT current_session_id FROM session_nodes WHERE session_key = ?",
        ordinarySession,
      )[0];
      if (!originalSession || typeof originalSession.current_session_id !== "string") {
        throw new Error("released ordinary session has no current session ID");
      }
      const originalSessionId = originalSession.current_session_id;
      const originalTranscript = rows(
        agentDb,
        "SELECT event_json FROM transcript_events WHERE session_id = ? ORDER BY seq",
        originalSessionId,
      );
      expect(originalTranscript.length).toBeGreaterThan(0);
      const originalResultRequests = (await requestsCarryingResult(ordinary.childSessionKey))
        .length;
      expect(originalResultRequests).toBeGreaterThan(0);
      async function assertOriginalOrdinaryState() {
        expect(await requestsCarryingResult(ordinary.childSessionKey)).toHaveLength(
          originalResultRequests,
        );
        expect(
          rows(
            agentDb,
            "SELECT current_session_id FROM session_nodes WHERE session_key = ?",
            ordinarySession,
          )[0],
        ).toEqual(originalSession);
        expect(
          rows(
            agentDb,
            "SELECT event_json FROM transcript_events WHERE session_id = ? ORDER BY seq",
            originalSessionId,
          ),
        ).toEqual(originalTranscript);
        expect(
          nativeRuns(ordinarySession).some(
            (task) => task.childSessionKey === ordinary.childSessionKey,
          ),
        ).toBe(true);
      }
      phases.push({
        phase: "released-created-state",
        ...releasedIdentity,
        ordinaryTaskId: ordinary.childSessionKey,
        sessionId: originalSessionId,
      });

      assertSchema(19, 17);
      const backupPath = path.join(prefix, "pre-upgrade.tar.gz");
      let upgradedIdentity: Awaited<ReturnType<typeof install>> | undefined;
      await restartState(async () => {
        const repoLink = path.join(gateway.workspaceDir, "repo");
        expect((await lstat(repoLink)).isSymbolicLink()).toBe(true);
        expect(await readlink(repoLink)).toBe(repoRoot);
        await unlink(repoLink);
        const backup = record(
          JSON.parse(
            (await runInstalled(["backup", "create", "--output", backupPath, "--verify", "--json"]))
              .stdout,
          ),
        );
        expect(backup.verified).toBe(true);
        const verified = record(
          JSON.parse((await runInstalled(["backup", "verify", backupPath, "--json"])).stdout),
        );
        expect(verified.ok).toBe(true);
        phases.push({
          phase: "released-verified-backup",
          archiveSha256: createHash("sha256")
            .update(await readFile(backupPath))
            .digest("hex"),
          schemaVersion: 19,
        });
        upgradedIdentity = await install(candidateTarball!);
        await runInstalled(["doctor", "--fix", "--non-interactive"]);
        assertSchema(candidateAgentSchemaVersion, candidateSharedSchemaVersion);
      });
      await assertOriginalOrdinaryState();
      const privateState = await privateChain("agent:qa:package-upgraded-private");
      phases.push({
        phase: "candidate-doctor-upgrade",
        ...upgradedIdentity,
        doctorExitCode: 0,
        privateChildren: privateState.children.length,
        resultsReadOnce: privateState.resultsReadOnce,
      });

      const pendingSession = "agent:qa:package-pending-private";
      heldProvider.arm();
      const kickoff = await send(
        pendingSession,
        "Subagent terminal reply QA check: private. Review the first child internally and remain silent.",
      );
      privateKickoffs.set(pendingSession, kickoff.runId);
      await waitForQaTransportCondition(() => heldProvider.childHeld() || undefined, 30_000, 50);
      await waitForQaTransportCondition(
        () =>
          events.some(
            (event) => isRecord(event) && event.runId === kickoff.runId && event.state === "final",
          ) || undefined,
        30_000,
        50,
      );
      await send(
        "agent:qa:package-main-blocker",
        "QA PACKAGE MAIN HOLD. repeated request queued reply gateway qa check",
      );
      await waitForQaTransportCondition(() => heldProvider.mainHeld() || undefined, 30_000, 50);
      heldProvider.releaseChild();
      const pendingInput = await waitForQaTransportCondition(
        async () => {
          await mock.terminalRequesters.settle(gateway);
          const pendingRow = rows(
            agentDb,
            "SELECT * FROM session_pending_inputs WHERE session_key = ? AND state = 'queued'",
            pendingSession,
          ).find((row) =>
            requiredSqlText(row, "message_json").includes("QA-PARENT-PRIVATE-CHILD1-"),
          );
          return pendingRow
            ? {
                ...pendingRow,
                input_id: requiredSqlText(pendingRow, "input_id"),
                run_id: requiredSqlText(pendingRow, "run_id"),
                session_id: requiredSqlText(pendingRow, "session_id"),
                message_json: requiredSqlText(pendingRow, "message_json"),
                consumed_event_id: requiredSqlValue(pendingRow, "consumed_event_id"),
                state: requiredSqlText(pendingRow, "state"),
              }
            : undefined;
        },
        60_000,
        50,
      );
      expect(pendingInput.consumed_event_id).toBeNull();
      const waitingPage = record(await history(pendingSession));
      expect(JSON.stringify(waitingPage)).not.toMatch(privateMarker);
      expect(waitingPage.pendingInputs).toMatchObject({ items: [], queuedCount: 0 });
      assertPrivateReplies(capturedReplies(pendingSession));
      const pendingNonce = /QA-PARENT-PRIVATE-CHILD1-[A-F0-9]{32}/u.exec(
        pendingInput.message_json,
      )?.[0];
      expect(pendingNonce).toBeTruthy();
      expect(
        JSON.stringify(
          rows(
            agentDb,
            "SELECT event_json FROM transcript_events WHERE session_id = ?",
            pendingInput.session_id,
          ),
        ),
      ).not.toContain(pendingNonce);
      const pendingChildKey = nativeRuns(pendingSession)[0]?.childSessionKey;
      if (typeof pendingChildKey !== "string") {
        throw new Error("queued private task has no child session key");
      }
      expect(await countResultReads(pendingChildKey)).toBe(0);
      phases.push({
        phase: "candidate-queued-private-input",
        sessionId: pendingInput.session_id,
        runId: pendingInput.run_id,
        state: pendingInput.state,
        shownToUser: false,
        consumed: false,
      });

      const captured = rows(
        stateDb,
        "SELECT run_id, child_session_key, controller_session_key, requester_session_key, created_at, payload_json FROM subagent_runs WHERE child_session_key = ?",
        pendingChildKey,
      )[0];
      if (!captured) {
        throw new Error("queued private task has no registry envelope");
      }
      const capturedRow = {
        ...captured,
        run_id: requiredSqlText(captured, "run_id"),
        child_session_key: requiredSqlText(captured, "child_session_key"),
        controller_session_key: requiredSqlValue(captured, "controller_session_key"),
        requester_session_key: requiredSqlText(captured, "requester_session_key"),
        created_at: requiredSqlValue(captured, "created_at"),
        payload_json: requiredSqlText(captured, "payload_json"),
      };
      const privatePayload = record(record(JSON.parse(capturedRow.payload_json)).parentCompletion);
      expect(record(privatePayload.execution).status).toBe("terminal");
      expect(record(privatePayload.completion).required).toBe(true);
      expect(["pending", "in_progress"]).toContain(record(privatePayload.delivery).status);
      expect(JSON.stringify(privatePayload.completion)).toMatch(privateMarker);
      const settledNonce = /QA-PARENT-PRIVATE-CHILD1-[A-F0-9]{32}/u.exec(
        JSON.stringify(
          await history(
            privateState.children.find((child) => child.title === "qa-terminal-private-first")!
              .childSessionKey as string,
          ),
        ),
      )?.[0];
      expect(settledNonce).toBeTruthy();
      const restartCursor = record(
        await (await fetch(`${mock.baseUrl}/debug/request-cursor`)).json(),
      ).cursor;
      await restartState(async () => {}, { ...pendingInput, childSessionKey: pendingChildKey });
      const resumedChildren = await waitForQaTransportCondition(
        () => {
          const children = nativeRuns(pendingSession);
          return children.length === 2 &&
            children.every(
              (child) => child.status === "completed" && child.deliveryStatus === "delivered",
            )
            ? children
            : undefined;
        },
        120_000,
        100,
      );
      expect(
        rows(agentDb, "SELECT * FROM session_pending_inputs WHERE session_key = ?", pendingSession),
      ).toEqual([]);
      expect(resumedChildren.map((child) => child.childSessionKey)).toContain(pendingChildKey);
      await assertEachResultReadOnce(resumedChildren);
      await assertEachResultReadOnce(privateState.children);
      expect(nativeRuns(privateState.sessionKey).map((task) => task.childSessionKey)).toEqual(
        privateState.children.map((task) => task.childSessionKey),
      );
      const restartRequests = await (
        await fetch(`${mock.baseUrl}/debug/requests?after=${String(restartCursor)}`)
      ).json();
      expect(JSON.stringify(restartRequests)).not.toContain(settledNonce);
      await assertPrivateHistory(privateState.sessionKey);
      await assertPrivateHistory(pendingSession);
      assertPrivateReplies(capturedReplies(privateState.sessionKey));
      assertPrivateReplies(capturedReplies(pendingSession));
      phases.push({
        phase: "candidate-restart-durability",
        waitingInputReadOnce: true,
        waitingInputPreserved: true,
        resumedChildren: resumedChildren.length,
        completedPrivateReplayCount: 0,
      });
      const readRow = rows(
        stateDb,
        "SELECT run_id, child_session_key, controller_session_key, requester_session_key, created_at, payload_json FROM subagent_runs WHERE child_session_key = ?",
        privateState.children[0]!.childSessionKey as string,
      )[0];
      if (!readRow) {
        throw new Error("read private task has no registry envelope");
      }
      expect(
        record(
          record(record(JSON.parse(requiredSqlText(readRow, "payload_json"))).parentCompletion)
            .delivery,
        ).status,
      ).toBe("delivered");

      let rollbackIdentity: Awaited<ReturnType<typeof install>> | undefined;
      await restartState(async ({ stateDir, configPath }) => {
        rollbackIdentity = await install(`openclaw@${releasedVersion}`);
        const target = path.join(prefix, "restored-backup");
        const emptyState = path.join(prefix, "empty-state");
        await mkdir(emptyState);
        const restored = record(
          JSON.parse(
            (
              await runInstalled(["backup", "restore", backupPath, "--target", target, "--json"], {
                ...gateway.runtimeEnv,
                OPENCLAW_STATE_DIR: emptyState,
              })
            ).stdout,
          ),
        );
        const manifest = record(
          JSON.parse(
            await readFile(
              path.join(target, String(restored.archiveRoot), "manifest.json"),
              "utf8",
            ),
          ),
        );
        expect(Array.isArray(manifest.assets)).toBe(true);
        const assets = (manifest.assets as unknown[]).map(record);
        expect(assets.filter((asset) => asset.kind === "state")).toHaveLength(1);
        expect(assets.filter((asset) => asset.kind === "config")).toHaveLength(1);
        const destinations = new Set([stateDir, configPath, gateway.workspaceDir]);
        for (const [index, asset] of assets.entries()) {
          const destination = String(asset.sourcePath);
          expect(destinations.has(destination)).toBe(true);
          await rename(destination, path.join(prefix, `post-upgrade-asset-${index}`));
          await rename(path.join(target, String(asset.archivePath)), destination);
        }
        assertSchema(19, 17);
      });
      const rollbackSession = "agent:qa:package-rollback-ordinary";
      const rollbackChild = await ordinaryChild(rollbackSession, "released");
      await assertOriginalOrdinaryState();
      expect(
        rows(agentDb, "SELECT * FROM session_nodes WHERE session_key = ?", privateState.sessionKey),
      ).toEqual([]);
      phases.push({
        phase: "released-backup-rollback",
        ...rollbackIdentity,
        ordinaryStatePreserved: true,
        postBackupPrivateWorkRestored: false,
        observedOrdinaryChildReply: true,
      });

      const probeParent = capturedRow.requester_session_key;
      const probeChild = capturedRow.child_session_key;
      await gateway.call("sessions.create", { key: probeParent });
      await gateway.call("sessions.create", { key: probeChild });
      const releasedChildEventCursor = events.length;
      const probeRun = record(
        await gateway.call("chat.send", {
          sessionKey: probeChild,
          idempotencyKey: capturedRow.run_id,
          message: "Subagent private completion QA worker: second. Finish with the private result.",
        }),
      );
      expect(probeRun.runId).toBe(capturedRow.run_id);
      await waitForQaTransportCondition(
        () =>
          events
            .slice(releasedChildEventCursor)
            .some(
              (event) =>
                isRecord(event) &&
                event.sessionKey === probeChild &&
                event.runId === capturedRow.run_id &&
                event.state === "final" &&
                privateMarker.test(JSON.stringify(replies([event.message]))),
            ) || undefined,
        30_000,
        100,
      );
      const probeCursor = record(
        await (await fetch(`${mock.baseUrl}/debug/request-cursor`)).json(),
      ).cursor;
      const probeEventCursor = events.length;
      await restartState(async () => {
        assertSchema(19, 17);
        const db = new DatabaseSync(stateDb);
        try {
          const insert = db.prepare(
            "INSERT INTO subagent_runs (run_id, child_session_key, controller_session_key, requester_session_key, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)",
          );
          for (const row of [capturedRow, readRow]) {
            insert.run(
              requiredSqlValue(row, "run_id"),
              requiredSqlValue(row, "child_session_key"),
              requiredSqlValue(row, "controller_session_key"),
              requiredSqlValue(row, "requester_session_key"),
              requiredSqlValue(row, "created_at"),
              requiredSqlValue(row, "payload_json"),
            );
          }
        } finally {
          db.close();
        }
        expect(
          rows(stateDb, "SELECT * FROM subagent_runs WHERE run_id = ?", capturedRow.run_id),
        ).toEqual([capturedRow]);
      });
      const atProjection = rows(
        stateDb,
        "SELECT * FROM subagent_runs WHERE run_id = ?",
        capturedRow.run_id,
      );
      const projection = record(await gateway.call("sessions.list", { agentId: "qa", limit: 100 }));
      expect(Array.isArray(projection.sessions)).toBe(true);
      const listed = projection.sessions as Record<string, unknown>[];
      expect(
        listed.find((session) => session.key === rollbackChild.childSessionKey)?.spawnedBy,
      ).toBe(rollbackSession);
      const privateChildProjection = listed.find((session) => session.key === probeChild);
      expect(privateChildProjection).toBeDefined();
      expect(privateChildProjection?.spawnedBy).toBeUndefined();
      expect(privateChildProjection?.controlOwnerSessionKey).toBeUndefined();
      await ordinaryChild("agent:qa:package-reader-ordinary", "released");
      await assertPrivateHistory(probeParent);
      assertPrivateReplies(capturedReplies(probeParent, probeEventCursor));
      expect(
        JSON.stringify(
          await (await fetch(`${mock.baseUrl}/debug/requests?after=${String(probeCursor)}`)).json(),
        ),
      ).not.toMatch(privateMarker);
      await assertEachResultReadOnce(privateState.children);
      await assertOriginalOrdinaryState();
      const remainingRows = rows(
        stateDb,
        "SELECT * FROM subagent_runs WHERE run_id = ?",
        capturedRow.run_id,
      );
      if (remainingRows.length > 0) {
        expect(remainingRows).toEqual([capturedRow]);
      }
      phases.push({
        phase: "released-registry-reader-probe",
        ...rollbackIdentity,
        syntheticRegistryFixture: true,
        capturedEnvelopeSha256: createHash("sha256").update(capturedRow.payload_json).digest("hex"),
        before: capturedRow,
        alreadyReadRow: readRow,
        alreadyReadReplayCount: 0,
        atProjection,
        after: remainingRows,
        lightweightProjectionSawEnvelope: atProjection.length === 1,
        ordinaryTopologyObserved: true,
        privateTopologyCount: 0,
        privateReplayCount: 0,
        agentSchemaVersion: 19,
        sharedSchemaVersion: 17,
      });

      let reopenedIdentity: Awaited<ReturnType<typeof install>> | undefined;
      await restartState(async () => {
        const db = new DatabaseSync(stateDb);
        try {
          const remove = db.prepare("DELETE FROM subagent_runs WHERE run_id = ?");
          remove.run(capturedRow.run_id);
          remove.run(requiredSqlValue(readRow, "run_id"));
        } finally {
          db.close();
        }
        reopenedIdentity = await install(candidateTarball!);
        await runInstalled(["doctor", "--fix", "--non-interactive"]);
        assertSchema(candidateAgentSchemaVersion, candidateSharedSchemaVersion);
      });
      await ordinaryChild("agent:qa:package-reopened-ordinary", "candidate");
      await assertOriginalOrdinaryState();
      await assertEachResultReadOnce(privateState.children);
      phases.push({
        phase: "candidate-reupgrade-after-rollback",
        ...reopenedIdentity,
        doctorExitCode: 0,
        ordinaryStatePreserved: true,
        observedOrdinaryReply: true,
      });
      expect(phases).toHaveLength(9);
      const privateTurnsShownLive = events
        .filter(isRecord)
        .filter(
          (event) =>
            privateKickoffs.has(event.sessionKey) &&
            event.state === "final" &&
            event.runId !== privateKickoffs.get(event.sessionKey),
        )
        .map((event) => JSON.stringify(replies([event.message])))
        .filter((reply) => /"text":"[^"]/u.test(reply));
      expect(privateTurnsShownLive).toEqual([]);
      passed = true;
    } finally {
      heldProvider.release();
      await observer?.stopAndWait();
      if (owner) {
        expect(
          (await owner.stop({ preserveToDir: path.join(evidenceDir, "cycle") })).errors,
        ).toEqual([]);
      }
      await mock.stop();
      await heldProvider.stop();
      const chatEvents = events
        .filter(isRecord)
        .slice(0, 100)
        .map((event) => ({
          sessionKey: event.sessionKey,
          runId: event.runId,
          state: event.state,
          replies: JSON.stringify(replies([event.message])).slice(0, 2048),
        }));
      await writeFile(
        path.join(evidenceDir, "verdict.json"),
        `${JSON.stringify({ passed, sourceTree, candidateSha256, released: published, phases, chatEvents, proof: "Only entries in phases represent completed assertions. Real installed executables and ordinary WebChat/native-subagent controls qualify each recorded phase.", limitation: "Released schema-19 builds cannot reopen the upgraded candidate database. Rollback restores a verified pre-upgrade backup and loses post-backup work. The released registry-reader probe is synthetic envelope insertion into genuine released data, not a full database downgrade. Same-candidate restart owns pending-input durability; abrupt crash windows are covered separately by Gateway/SQLite tests. Chat observers cover connected post-startup intervals, supplemented by durable history/provider records. Child-session events and parent-session tool arguments remain operator-visible." }, null, 2)}\n`,
      );
    }
  }, 1_500_000);
});

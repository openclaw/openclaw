// Gateway agent and artifact API tests cover composed RPC behavior through a real server.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { clearConfigCache, clearRuntimeConfigSnapshot } from "../config/config.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  appendTranscriptMessage,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { clearSessionStoreCacheForTest } from "../config/sessions/store-writer-state.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import {
  attachManagedOutgoingMediaToMessage,
  cleanupManagedOutgoingMediaRecords,
  createManagedOutgoingMediaBlocks,
} from "./managed-image-attachments.js";
import { listManagedImageRecordEntries } from "./managed-image-record-store.js";
import { ADMIN_SCOPE, READ_SCOPE } from "./method-scopes.js";
import { GatewayStartupCleanupError } from "./server-shutdown.js";
import { startGatewayServer } from "./server.js";
import { connectGatewayClient, disconnectGatewayClient } from "./test-helpers.e2e.js";
import { GATEWAY_STARTUP_MUTATED_ENV_KEYS } from "./test-helpers.env.js";
import { acquireGatewayE2ePortBlock } from "./test-helpers.listener.js";
import type {
  WorkerEnvironmentServiceContract,
  WorkerEnvironmentServiceRecord,
} from "./worker-environments/service-contract.js";

const injectedWorkerService = vi.hoisted(() => {
  const records = new Map<string, WorkerEnvironmentServiceRecord>();
  const idempotency = new Map<string, string>();
  let createCount = 0;

  const service = {
    listForDisplay: () => ({ environments: [...records.values()], unreadable: [] }),
    get: (environmentId: string) => records.get(environmentId),
    readPreparedPoolSummary: () => ({ maxTotal: 4, reservedEnvironmentIds: [] }),
    readReadyWorkerTarget: () => 1,
    createWithRequest: async ({
      profileId,
      idempotencyKey,
      beforeProvision,
    }: Parameters<WorkerEnvironmentServiceContract["createWithRequest"]>[0]) => {
      const existingId = idempotency.get(idempotencyKey);
      if (existingId) {
        return records.get(existingId)!;
      }
      beforeProvision?.();
      createCount += 1;
      const environmentId = `worker-qa-${createCount}`;
      const record: WorkerEnvironmentServiceRecord = {
        environmentId,
        providerId: profileId,
        profileId,
        leaseId: `lease-${createCount}`,
        resourceReceipt: null,
        retention: null,
        sharedHost: null,
        state: "ready",
        ownerEpoch: 1,
        createdAtMs: 1_800_000_000_000,
        idleSinceAtMs: null,
        destroyRequestedAtMs: null,
        attachedSessionIds: [],
        desktopAvailable: false,
        desktopApps: [],
        tunnelStatus: "stopped",
      };
      records.set(environmentId, record);
      idempotency.set(idempotencyKey, environmentId);
      return record;
    },
    destroyUnattached: async (environmentId: string) => {
      const current = records.get(environmentId);
      if (!current) {
        throw Object.assign(new Error("unknown environment"), {
          code: "environment_not_found",
        });
      }
      const destroyed = { ...current, state: "destroyed" as const };
      records.set(environmentId, destroyed);
      return destroyed;
    },
  };

  return {
    service,
    createCount: () => createCount,
    reset: () => {
      records.clear();
      idempotency.clear();
      createCount = 0;
    },
  };
});

vi.mock("./server-request-context.js", async () => {
  const actual = await vi.importActual<typeof import("./server-request-context.js")>(
    "./server-request-context.js",
  );
  return {
    ...actual,
    createGatewayRequestContext: (
      params: Parameters<typeof actual.createGatewayRequestContext>[0],
    ) => {
      const context = actual.createGatewayRequestContext(params);
      // The context contract is the runtime owner of environment RPC dependencies.
      context.workerEnvironmentService = injectedWorkerService.service as never;
      return context;
    },
  };
});

const ENV_KEYS = [
  "HOME",
  ...GATEWAY_STARTUP_MUTATED_ENV_KEYS,
  "OPENCLAW_STATE_DIR",
  "OPENCLAW_CONFIG_PATH",
  "OPENCLAW_GATEWAY_TOKEN",
  "OPENCLAW_GATEWAY_PASSWORD",
  "OPENCLAW_SKIP_CHANNELS",
  "OPENCLAW_SKIP_GMAIL_WATCHER",
  "OPENCLAW_SKIP_CRON",
  "OPENCLAW_SKIP_CANVAS_HOST",
  "OPENCLAW_SKIP_BROWSER_CONTROL_SERVER",
  "OPENCLAW_SKIP_PROVIDERS",
  "OPENCLAW_DISABLE_BUNDLED_PLUGINS",
] as const;

type Cleanup = () => Promise<void> | void;

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("Gateway agent and artifact APIs", () => {
  const cleanup: Cleanup[] = [];

  beforeEach(() => {
    injectedWorkerService.reset();
  });

  afterEach(async () => {
    for (const step of cleanup.splice(0).toReversed()) {
      await step();
    }
    clearSessionStoreCacheForTest();
    clearRuntimeConfigSnapshot();
    clearConfigCache();
  });

  it("composes agent, environment, and artifact RPCs over one real Gateway", async () => {
    const envSnapshot = captureEnv([...ENV_KEYS]);
    cleanup.push(async () => {
      closeOpenClawAgentDatabasesForTest();
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
      envSnapshot.restore();
    });

    const tempHome = tempDirs.make("gateway-agent-artifacts-");
    const stateDir = path.join(tempHome, ".openclaw");
    const configPath = path.join(stateDir, "openclaw.json");
    const mainWorkspace = path.join(tempHome, "workspace-main");
    const createdWorkspace = path.join(tempHome, "workspace-artifact-agent");
    const token = "gateway-agent-artifacts-token";
    await fs.mkdir(mainWorkspace, { recursive: true });
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(
      configPath,
      `${JSON.stringify(
        {
          gateway: { auth: { mode: "token", token } },
          agents: {
            entries: {
              main: { workspace: mainWorkspace },
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    setTestEnvValue("HOME", tempHome);
    setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
    setTestEnvValue("OPENCLAW_CONFIG_PATH", configPath);
    setTestEnvValue("OPENCLAW_GATEWAY_TOKEN", token);
    setTestEnvValue("OPENCLAW_SKIP_CHANNELS", "1");
    setTestEnvValue("OPENCLAW_SKIP_GMAIL_WATCHER", "1");
    setTestEnvValue("OPENCLAW_SKIP_CRON", "1");
    setTestEnvValue("OPENCLAW_SKIP_CANVAS_HOST", "1");
    setTestEnvValue("OPENCLAW_SKIP_BROWSER_CONTROL_SERVER", "1");
    setTestEnvValue("OPENCLAW_SKIP_PROVIDERS", "1");
    setTestEnvValue("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    clearSessionStoreCacheForTest();

    const claim = await acquireGatewayE2ePortBlock();
    // Restarts reuse the port, so the claim outlives each server.
    let server: Awaited<ReturnType<typeof startGatewayServer>> | undefined;
    let releaseClaim: (() => Promise<void>) | undefined = claim.release;
    cleanup.push(async () => {
      await server?.close();
      await releaseClaim?.();
    });
    const recoveryRestart = vi.fn(() => {
      throw new Error("Agent mutations must hot-apply without a recovery restart");
    });
    const startServer = () =>
      startGatewayServer(claim.port, {
        bind: "loopback",
        auth: { mode: "token", token },
        controlUiEnabled: false,
        hotReloadRecovery: recoveryRestart,
      }).catch((error: unknown) => {
        // Incomplete startup rollback can leave the listener bound; keep the port claimed.
        if (
          collectNestedErrorCandidates(error).some(
            (cause) => cause instanceof GatewayStartupCleanupError,
          )
        ) {
          releaseClaim = undefined;
        }
        throw error;
      });
    setTestEnvValue("OPENCLAW_GATEWAY_PORT", String(claim.port));
    server = await startServer();

    let client = await connectGatewayClient({
      url: `ws://127.0.0.1:${claim.port}`,
      token,
      clientDisplayName: "gateway agent artifact APIs",
      scopes: [ADMIN_SCOPE, READ_SCOPE],
      timeoutMs: 30_000,
    });
    cleanup.push(() => disconnectGatewayClient(client));
    const restartGateway = async (clientDisplayName: string) => {
      await disconnectGatewayClient(client);
      await server?.close();
      server = undefined;
      clearRuntimeConfigSnapshot();
      clearConfigCache();
      server = await startServer();
      client = await connectGatewayClient({
        url: `ws://127.0.0.1:${claim.port}`,
        token,
        clientDisplayName,
        scopes: [ADMIN_SCOPE, READ_SCOPE],
        timeoutMs: 30_000,
      });
    };

    const createdEnvironment = await client.request<{
      id: string;
      status: string;
      worker: { providerId: string; state: string };
    }>("environments.create", {
      profileId: "qa-provider",
      idempotencyKey: "qa-environment-request",
    });
    const replayedEnvironment = await client.request<{ id: string }>("environments.create", {
      profileId: "qa-provider",
      idempotencyKey: "qa-environment-request",
    });
    expect(createdEnvironment).toMatchObject({
      id: "worker-qa-1",
      status: "available",
      worker: { providerId: "qa-provider", state: "ready" },
    });
    expect(replayedEnvironment.id).toBe(createdEnvironment.id);
    expect(injectedWorkerService.createCount()).toBe(1);
    await expect(client.request("environments.list", {})).resolves.toMatchObject({
      environments: expect.arrayContaining([
        expect.objectContaining({ id: createdEnvironment.id, status: "available" }),
      ]),
    });
    await expect(
      client.request("environments.status", { environmentId: createdEnvironment.id }),
    ).resolves.toMatchObject({ id: createdEnvironment.id, status: "available" });
    await expect(
      client.request("environments.destroy", { environmentId: createdEnvironment.id }),
    ).resolves.toMatchObject({
      id: createdEnvironment.id,
      status: "unavailable",
      worker: { state: "destroyed" },
    });

    const createdAgent = await client.request<{
      ok: true;
      agentId: string;
      workspace: string;
    }>("agents.create", {
      name: "Artifact Agent",
      workspace: createdWorkspace,
    });
    expect(createdAgent).toMatchObject({
      ok: true,
      agentId: "artifact-agent",
      workspace: createdWorkspace,
    });
    await restartGateway("gateway agent artifact APIs after create");
    const createdEnvironmentAfterRestart = await client.request<{ id: string }>(
      "environments.create",
      {
        profileId: "qa-provider",
        idempotencyKey: "qa-environment-request-after-restart",
      },
    );
    await expect(client.request("environments.list", {})).resolves.toMatchObject({
      environments: expect.arrayContaining([
        expect.objectContaining({
          id: createdEnvironmentAfterRestart.id,
          status: "available",
        }),
      ]),
    });
    await expect(client.request("agents.list", {})).resolves.toMatchObject({
      agents: expect.arrayContaining([
        expect.objectContaining({
          id: createdAgent.agentId,
          workspace: createdWorkspace,
        }),
      ]),
    });
    await expect(
      client.request("agents.update", {
        agentId: createdAgent.agentId,
        name: "Artifact Steward",
      }),
    ).resolves.toEqual({ ok: true, agentId: createdAgent.agentId });

    const fileContent = "# Artifact steward\n\nOwns durable artifact verification.\n";
    const expectedHash = createHash("sha256").update(fileContent).digest("hex");
    await expect(
      client.request("agents.files.set", {
        agentId: createdAgent.agentId,
        name: "AGENTS.md",
        content: fileContent,
      }),
    ).resolves.toMatchObject({
      ok: true,
      file: { name: "AGENTS.md", content: fileContent, missing: false },
    });
    await expect(
      client.request("agents.files.list", { agentId: createdAgent.agentId }),
    ).resolves.toMatchObject({
      files: expect.arrayContaining([
        expect.objectContaining({
          name: "AGENTS.md",
          missing: false,
          size: Buffer.byteLength(fileContent),
        }),
      ]),
    });
    const fileResult = await client.request<{
      file: { content: string; name: string; missing: boolean };
    }>("agents.files.get", {
      agentId: createdAgent.agentId,
      name: "AGENTS.md",
    });
    expect(fileResult.file).toMatchObject({
      name: "AGENTS.md",
      content: fileContent,
      missing: false,
    });
    expect(createHash("sha256").update(fileResult.file.content).digest("hex")).toBe(expectedHash);

    const sessionKey = "agent:main:artifact-api";
    const sessionId = "gateway-agent-artifact-session";
    const messageId = "gateway-agent-artifact-message";
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
    const scope = { agentId: "main", sessionId, sessionKey, storePath };
    await upsertSessionEntryCore(scope, { sessionId, updatedAt: Date.now() });
    const documentFixtures = [
      {
        name: "artifact.json",
        mimeType: "application/json",
        body: Buffer.from('{"ready":true}\n'),
      },
      {
        name: "report.pdf",
        mimeType: "application/pdf",
        body: Buffer.from("%PDF-1.4\n% OpenClaw artifact proof\n"),
      },
    ];
    await Promise.all(
      documentFixtures.map((fixture) =>
        fs.writeFile(path.join(mainWorkspace, fixture.name), fixture.body),
      ),
    );
    const managedBlocks = await createManagedOutgoingMediaBlocks({
      sessionKey,
      agentId: "main",
      items: documentFixtures.map((fixture) => ({
        url: path.join(mainWorkspace, fixture.name),
        filename: fixture.name,
        mimeType: fixture.mimeType,
        trustedLocal: true,
      })),
      localRoots: [mainWorkspace],
      stateDir,
    });
    expect(managedBlocks).toHaveLength(2);
    // Startup maintenance may run after preparation but before transcript commit.
    await cleanupManagedOutgoingMediaRecords({ stateDir });
    expect(await listManagedImageRecordEntries({ stateDir, sessionKey })).toHaveLength(2);
    await appendTranscriptMessage(scope, {
      eventId: messageId,
      message: {
        role: "assistant",
        content: managedBlocks,
        timestamp: Date.now(),
        __openclaw: {
          id: messageId,
          seq: 1,
        },
      } as never,
    });
    expect(
      await attachManagedOutgoingMediaToMessage({ messageId, blocks: managedBlocks, stateDir }),
    ).toBe(true);

    await disconnectGatewayClient(client);
    client = await connectGatewayClient({
      url: `ws://127.0.0.1:${claim.port}`,
      token,
      clientDisplayName: "gateway artifact APIs after reload",
      scopes: [ADMIN_SCOPE, READ_SCOPE],
      timeoutMs: 30_000,
    });
    type ArtifactList = {
      artifacts: Array<{
        id: string;
        sessionKey: string;
        type: string;
        title: string;
        mimeType?: string;
        download: { mode: string };
      }>;
    };
    const reloadedArtifactList = await client.request<ArtifactList>("artifacts.list", {
      sessionKey,
    });
    expect(reloadedArtifactList.artifacts.map((artifact) => artifact.title)).toEqual([
      "artifact.json",
      "report.pdf",
    ]);
    expect(reloadedArtifactList.artifacts.every((artifact) => artifact.type === "file")).toBe(true);
    expect(await listManagedImageRecordEntries({ stateDir, sessionKey })).toHaveLength(2);

    await restartGateway("gateway artifact APIs after document restart");
    expect(await listManagedImageRecordEntries({ stateDir, sessionKey })).toHaveLength(2);
    const artifactList = await client.request<ArtifactList>("artifacts.list", {
      sessionKey,
    });
    expect(artifactList.artifacts).toHaveLength(2);
    for (const fixture of documentFixtures) {
      const artifact = artifactList.artifacts.find((entry) => entry.title === fixture.name);
      expect(artifact).toMatchObject({
        sessionKey,
        type: "file",
        title: fixture.name,
        mimeType: fixture.mimeType,
        download: { mode: "url" },
      });
      await expect(
        client.request("artifacts.get", {
          sessionKey,
          artifactId: artifact?.id,
        }),
      ).resolves.toMatchObject({ artifact: { id: artifact?.id, sessionKey } });

      const download = await client.request<{ url: string; expiresAt: string }>(
        "artifacts.download",
        {
          sessionKey,
          artifactId: artifact?.id,
        },
      );
      expect(download.url).toContain("mediaTicket=");
      expect(download.expiresAt).toBeTruthy();
      const downloadUrl = `http://127.0.0.1:${claim.port}${download.url}`;
      const response = await fetch(downloadUrl);
      expect(response.status).toBe(200);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(fixture.body);
      const head = await fetch(downloadUrl, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect((await head.arrayBuffer()).byteLength).toBe(0);
      const range = await fetch(downloadUrl, { headers: { Range: "bytes=0-3" } });
      expect(range.status).toBe(206);
      expect(Buffer.from(await range.arrayBuffer())).toEqual(fixture.body.subarray(0, 4));
    }

    const appendAt = Date.now();
    await appendTranscriptMessage(scope, {
      eventId: "gateway-agent-artifact-chatter",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Plain progress without attachments." }],
        timestamp: appendAt,
      } as never,
    });
    await appendTranscriptMessage(scope, {
      eventId: "gateway-agent-artifact-upload",
      message: {
        role: "user",
        content: "Please review this screenshot.",
        timestamp: appendAt + 1,
        __openclaw: {
          media: [
            {
              url: "media://inbound/upload---0b6f3d7e.png",
              contentType: "image/png",
              kind: "image",
              fileName: "upload.png",
              sizeBytes: 2048,
            },
          ],
        },
      } as never,
    });
    await appendTranscriptMessage(scope, {
      eventId: "gateway-agent-artifact-directive",
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: `Here is the summary.\n\nMEDIA:${path.join(mainWorkspace, "report.pdf")}`,
          },
        ],
        timestamp: appendAt + 2,
      } as never,
    });
    const { attachments } = await client.request<{
      attachments: {
        messages: Array<{
          role: string;
          content: unknown;
          __openclaw?: { id?: string; seq?: number };
        }>;
        sessionId: string;
        truncated?: boolean;
      };
    }>("artifacts.list", { sessionKey });
    expect(attachments.truncated).toBeUndefined();
    expect(attachments.sessionId).toBe(sessionId);
    expect(attachments.messages.map((message) => message["__openclaw"]?.seq)).toEqual([1, 3, 4]);
    const [managed, upload, directive] = attachments.messages;
    expect(managed?.content).toHaveLength(2);
    expect(upload).toMatchObject({
      role: "user",
      content: [],
      __openclaw: { media: [expect.objectContaining({ fileName: "upload.png" })] },
    });
    // Only the directive survives; the reply prose never leaves the Gateway.
    expect(directive?.content).toEqual([
      { type: "text", text: `MEDIA:${path.join(mainWorkspace, "report.pdf")}` },
    ]);

    const artifact = artifactList.artifacts[0]!;

    await expect(
      client.request("artifacts.get", {
        sessionKey,
        artifactId: "artifact_unknown",
      }),
    ).rejects.toThrow(/artifact not found/i);
    await expect(
      client.request("artifacts.get", {
        sessionKey,
        agentId: createdAgent.agentId,
        artifactId: artifact.id,
      }),
    ).rejects.toThrow('agent "artifact-agent" does not match session key agent "main"');

    await expect(
      client.request("agents.delete", {
        agentId: createdAgent.agentId,
        deleteFiles: false,
      }),
    ).resolves.toMatchObject({ ok: true, agentId: createdAgent.agentId });
    await restartGateway("gateway agent artifact APIs after delete");
    const finalAgents = await client.request<{ agents: Array<{ id: string }> }>("agents.list", {});
    expect(finalAgents.agents.map((entry) => entry.id)).not.toContain(createdAgent.agentId);
    expect(recoveryRestart).not.toHaveBeenCalled();
  }, 120_000);
});

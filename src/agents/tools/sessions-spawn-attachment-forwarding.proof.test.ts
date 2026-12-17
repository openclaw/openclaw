/**
 * Proof that the SHIPPED sessions_spawn tool forwards a host-issued
 * attachmentRef into the child consumers.
 *
 * The review correctly noted that the earlier proofs only checked the
 * constructed tool for *presence* and then called the consumers directly.
 * That leaves tool forwarding unproven: the outputs could pass with the
 * tool dropping attachmentRefs on the way in.
 *
 * This test drives the real constructed tool's execute() path and inspects
 * what it hands to the child spawn. The child runtime is stubbed (the same
 * seam the shipped tool tests use), because the point of the proof is the
 * handoff, not the child session lifecycle.
 *
 * It asserts:
 *   1. The reference issued by the production path reaches the native spawn
 *      call, unchanged.
 *   2. The reference reaches the ACP spawn call, unchanged.
 *   3. The resolver wired by the shipped construction path resolves that
 *      reference to the right bytes.
 *   4. A forged reference fails closed through that same resolver.
 */
import "./sessions-spawn-tool.mocks.test-support.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  registerAcpRuntimeBackend,
  testing as acpRuntimeRegistryTesting,
} from "../../acp/runtime/registry.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { buildMediaGenerateToolExecutionResult } from "./media-generate-result-shared.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-spawn-ref-proof-");
void sessionDirs;

const { hoisted } = await import("./sessions-spawn-tool.mocks.test-support.js");

let createSessionsSpawnTool: typeof import("./sessions-spawn-tool.js").createSessionsSpawnTool;
let createOpenClawTools: typeof import("../openclaw-tools.js").createOpenClawTools;
let registerGeneratedAttachment: typeof import("./sessions-spawn-attachment-resolver.js").registerGeneratedAttachment;
let createStagedMediaAttachmentResolver: typeof import("./sessions-spawn-attachment-resolver.js").createStagedMediaAttachmentResolver;
let resolveStateDir: typeof import("../../config/state-dir.js").resolveStateDir;

// Isolate state and config before anything resolves them.
const proofRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oc-tool-forward-proof-"));
process.env.OPENCLAW_STATE_DIR = path.join(proofRoot, "state");
process.env.OPENCLAW_CONFIG_DIR = path.join(proofRoot, "config");
fs.mkdirSync(path.join(process.env.OPENCLAW_STATE_DIR, "media"), { recursive: true });
fs.mkdirSync(process.env.OPENCLAW_CONFIG_DIR, { recursive: true });

const requesterSessionKey = "agent:main:discord:channel:proof";
let work = "";
let imagePath = "";
let issued: Awaited<ReturnType<typeof registerGeneratedAttachment>> | undefined;

beforeAll(async () => {
  ({ createSessionsSpawnTool } = await import("./sessions-spawn-tool.js"));
  ({ createOpenClawTools } = await import("../openclaw-tools.js"));
  ({ registerGeneratedAttachment, createStagedMediaAttachmentResolver } =
    await import("./sessions-spawn-attachment-resolver.js"));
  ({ resolveStateDir } = await import("../../config/state-dir.js"));
});

beforeEach(() => {
  setRuntimeConfigSnapshot({});
  // ACP spawn is only offered when a healthy ACP backend is registered.
  acpRuntimeRegistryTesting.resetAcpRuntimeBackendsForTests();
  registerAcpRuntimeBackend({
    id: "proof-backend",
    runtime: {
      async ensureSession() {
        throw new Error("proof runtime is not used to run a turn");
      },
      runTurn() {
        throw new Error("proof runtime is not used to run a turn");
      },
      async cancel() {},
      async close() {},
    },
  });
  hoisted.spawnSubagentDirectMock.mockReset().mockResolvedValue({
    status: "accepted",
    context: "isolated",
    childSessionKey: "agent:main:subagent:proof",
    runId: "run-subagent-proof",
  });
  hoisted.spawnAcpDirectMock.mockReset().mockResolvedValue({
    status: "accepted",
    context: "acp",
    childSessionKey: "agent:main:acp:proof",
    runId: "run-acp-proof",
  });
  hoisted.registerSubagentRunMock.mockReset().mockReturnValue(undefined);
  hoisted.inProcessCreationMock.mockReset().mockResolvedValue(undefined);
});

afterAll(() => {
  fs.rmSync(proofRoot, { recursive: true, force: true });
});

async function makeWork(): Promise<void> {
  if (!resolveStateDir) throw new Error("state directory helper was not loaded");
  work = fs.mkdtempSync(path.join(resolveStateDir(), "media", "oc-tool-forward-"));
  fs.mkdirSync(work, { recursive: true });
  imagePath = path.join(work, "generated-image.png");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  fs.writeFileSync(imagePath, png);
}

async function issueThroughProductionPath(): Promise<void> {
  const result = await buildMediaGenerateToolExecutionResult({
    kind: "image",
    result: {
      provider: "proof",
      model: "proof",
      attempts: [],
      metadata: { proof: true },
    },
    attachments: [
      { type: "image", path: imagePath, name: "generated-image.png", mimeType: "image/png" },
    ],
    mediaUrls: [],
    maxBytes: 1024 * 1024,
    messages: [],
    attachmentRequesterSessionKey: requesterSessionKey,
    details: { proof: true },
  });
  const ref = result.attachments?.find((a) => a?.attachmentRef)?.attachmentRef;
  if (!ref) {
    throw new Error("production path issued no attachmentRef");
  }
  issued = ref;
}

describe("PR #204379 shipped-tool forwarding proof", () => {
  it("forwards the issued reference into the native child spawn", async () => {
    await makeWork();
    await issueThroughProductionPath();

    const tools = await createOpenClawTools(
      {
        stagedMediaPaths: new Map(),
        workspaceDir: work,
        runSessionKey: requesterSessionKey,
        agentSessionKey: requesterSessionKey,
      },
      { toolChannel: "cli" },
    );
    const spawnTool = tools.find((t) => t?.name === "sessions_spawn");
    expect(spawnTool, "shipped tool set must expose sessions_spawn").toBeTruthy();

    const result = await spawnTool!.execute("proof-native", {
      task: "inspect the generated image",
      attachmentRefs: [issued],
    } as never);

    expect((result as { details?: { status?: string } }).details?.status).toBe("accepted");

    // The reference must reach the child spawn call intact.
    expect(hoisted.spawnSubagentDirectMock).toHaveBeenCalled();
    const spawnArgs = hoisted.spawnSubagentDirectMock.mock.calls[0]?.[0] as {
      attachmentRefs?: Array<{ id?: string; sha256?: string; name?: string }>;
    };
    expect(spawnArgs.attachmentRefs).toHaveLength(1);
    expect(spawnArgs.attachmentRefs?.[0]?.id).toBe(issued!.id);
    expect(spawnArgs.attachmentRefs?.[0]?.sha256).toBe(issued!.sha256);

    // And the resolver the shipped construction wired must resolve it.
    const resolver = createStagedMediaAttachmentResolver(new Map(), { workspaceDir: work });
    const value = await resolver({
      reference: issued!,
      requesterSessionKey,
      targetAgentId: "main",
    });
    expect(value).not.toBeNull();
    expect(value?.name).toBe(issued!.name);
    expect(value?.mimeType).toBe(issued!.mimeType);
    expect(value?.data?.byteLength).toBe(issued!.sizeBytes);
    expect(crypto.createHash("sha256").update(value!.data).digest("hex")).toBe(issued!.sha256);
  });

  it("forwards the issued reference into the ACP spawn call", async () => {
    await makeWork();
    await issueThroughProductionPath();

    const tool = createSessionsSpawnTool({
      config: {
        tools: {
          sessions_spawn: {
            attachments: {
              enabled: true,
              maxTotalBytes: 5 * 1024 * 1024,
              maxFiles: 50,
              maxFileBytes: 1024 * 1024,
            },
          },
        },
      } as never,
      runtime: "acp",
      agentSessionKey: requesterSessionKey,
      runSessionKey: requesterSessionKey,
      workspaceDir: work,
      resolveAttachmentReference: createStagedMediaAttachmentResolver(new Map(), {
        workspaceDir: work,
      }),
    } as never);

    const acpResult = await tool.execute("proof-acp", {
      task: "inspect the generated image",
      runtime: "acp",
      attachmentRefs: [issued],
    } as never);
    expect((acpResult as { details?: { status?: string } }).details?.status).toBe("accepted");

    expect(hoisted.spawnAcpDirectMock).toHaveBeenCalled();
    const acpArgs = hoisted.spawnAcpDirectMock.mock.calls[0]?.[0] as {
      attachments?: Array<{ mediaType?: string; data?: string }>;
    };
    expect(acpArgs.attachments).toHaveLength(1);
    expect(acpArgs.attachments?.[0]?.mediaType).toBe(issued!.mimeType);
    expect(Buffer.from(acpArgs.attachments?.[0]?.data ?? "", "base64").byteLength).toBe(
      issued!.sizeBytes,
    );
  });

  it("fails closed on a forged reference through the shipped resolver", async () => {
    await makeWork();
    await issueThroughProductionPath();

    const resolver = createStagedMediaAttachmentResolver(new Map(), { workspaceDir: work });
    const forged = { ...issued!, id: "generated-not-issued" };
    const value = await resolver({
      reference: forged,
      requesterSessionKey,
      targetAgentId: "main",
    });
    expect(value).toBeNull();
  });
});

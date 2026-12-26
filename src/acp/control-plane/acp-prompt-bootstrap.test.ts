import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readGlobalSingleton } from "../../shared/global-singleton.js";
import {
  prepareAcpTurnPromptContext,
  readAcpPromptBootstrapFingerprint,
  recordAcpPromptBootstrapFingerprint,
} from "./acp-prompt-bootstrap.js";

function createMeta(overrides: Partial<SessionAcpMeta> = {}): SessionAcpMeta {
  return {
    backend: "acpx",
    agent: "codex",
    runtimeSessionName: "acp-session-1",
    mode: "persistent",
    state: "idle",
    lastActivityAt: 1_000,
    identity: {
      state: "resolved",
      agentSessionId: "agent-session-1",
      source: "status",
      lastUpdatedAt: 1_000,
    },
    ...overrides,
  };
}

describe("prepareAcpTurnPromptContext", () => {
  const cfg = {} as OpenClawConfig;
  const tempDirs: string[] = [];

  async function createWorkspace(files: Record<string, string>): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-acp-bootstrap-"));
    tempDirs.push(dir);
    await Promise.all(
      Object.entries(files).map(([name, content]) =>
        fs.writeFile(path.join(dir, name), content, "utf8"),
      ),
    );
    return dir;
  }

  beforeEach(() => {
    const fingerprints = readGlobalSingleton(
      Symbol.for("openclaw.acpPromptBootstrapFingerprints"),
    );
    if (fingerprints instanceof Map) {
      fingerprints.clear();
    }
  });

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  it("injects workspace instructions on turn 1 while keeping transcriptPromptText clean", async () => {
    const workspaceDir = await createWorkspace({
      "AGENTS.md": "Follow repo rules.",
      "SOUL.md": "Be concise and helpful.",
      "MEMORY.md": "Private Q4 note.",
    });

    const result = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      sessionId: "sess-1",
      chatType: "direct",
      promptText: "Summarize Q4 spend.",
      meta: createMeta({ cwd: workspaceDir }),
      workspaceDir,
    });

    expect(result.injectedBootstrap).toBe(true);
    expect(result.bootstrapFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(result.transcriptPromptText).toBe("Summarize Q4 spend.");
    expect(result.workspaceDir).toBe(workspaceDir);
    expect(result.promptText).toContain("<openclaw-agent-persona>");
    expect(result.promptText).toContain("Follow repo rules.");
    expect(result.promptText).toContain("Be concise and helpful.");
    expect(result.promptText).toContain("Private Q4 note.");
    expect(result.promptText).toContain("Summarize Q4 spend.");
    expect(result.promptText.indexOf("<openclaw-agent-persona>")).toBeLessThan(
      result.promptText.indexOf("Summarize Q4 spend."),
    );
  });

  it("omits private MEMORY.md on shared group and channel ACP turns", async () => {
    const workspaceDir = await createWorkspace({
      "AGENTS.md": "Shared workspace rules.",
      "SOUL.md": "Helpful assistant.",
      "MEMORY.md": "Secret DM-only memory.",
    });

    for (const chatType of ["group", "channel"] as const) {
      const result = await prepareAcpTurnPromptContext({
        cfg,
        agentId: "finance",
        sessionKey: "agent:finance:acp:bound-1",
        sessionId: `sess-${chatType}`,
        chatType,
        promptText: "Status update?",
        meta: createMeta({ cwd: workspaceDir }),
        workspaceDir,
      });

      expect(result.injectedBootstrap).toBe(true);
      expect(result.promptText).toContain("Shared workspace rules.");
      expect(result.promptText).toContain("Helpful assistant.");
      expect(result.promptText).not.toContain("Secret DM-only memory.");
      expect(result.promptText).not.toContain("MEMORY.md");
    }
  });

  it("suppresses duplicate injection on unchanged follow-up turns", async () => {
    const workspaceDir = await createWorkspace({
      "SOUL.md": "Be concise and helpful.",
    });

    const turn1 = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      chatType: "direct",
      promptText: "Turn 1",
      meta: createMeta({ cwd: workspaceDir }),
      workspaceDir,
    });

    const turn2 = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      chatType: "direct",
      promptText: "Turn 2",
      meta: createMeta({ cwd: workspaceDir }),
      workspaceDir,
      previousBootstrapFingerprint: turn1.bootstrapFingerprint,
    });

    expect(turn2.injectedBootstrap).toBe(false);
    expect(turn2.bootstrapFingerprint).toBe(turn1.bootstrapFingerprint);
    expect(turn2.promptText).toBe("Turn 2");
    expect(turn2.transcriptPromptText).toBe("Turn 2");
  });

  it("re-injects when workspace files change or agentSessionId changes", async () => {
    const workspaceDir = await createWorkspace({
      "SOUL.md": "Initial instructions.",
    });

    const turn1 = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      chatType: "direct",
      promptText: "Turn 1",
      meta: createMeta({ cwd: workspaceDir }),
      workspaceDir,
    });

    await fs.writeFile(path.join(workspaceDir, "SOUL.md"), "Updated instructions.", "utf8");
    const afterEdit = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      chatType: "direct",
      promptText: "Turn 2",
      meta: createMeta({ cwd: workspaceDir }),
      workspaceDir,
      previousBootstrapFingerprint: turn1.bootstrapFingerprint,
    });
    expect(afterEdit.injectedBootstrap).toBe(true);
    expect(afterEdit.bootstrapFingerprint).not.toBe(turn1.bootstrapFingerprint);
    expect(afterEdit.promptText).toContain("Updated instructions.");

    const afterSessionChange = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      chatType: "direct",
      promptText: "Turn 3",
      meta: createMeta({
        cwd: workspaceDir,
        identity: {
          state: "resolved",
          agentSessionId: "agent-session-2",
          source: "status",
          lastUpdatedAt: 2_000,
        },
      }),
      workspaceDir,
      previousBootstrapFingerprint: afterEdit.bootstrapFingerprint,
    });
    expect(afterSessionChange.injectedBootstrap).toBe(true);
    expect(afterSessionChange.bootstrapFingerprint).not.toBe(afterEdit.bootstrapFingerprint);
  });

  it("omits private MEMORY.md when chatType is omitted", async () => {
    const workspaceDir = await createWorkspace({
      "AGENTS.md": "Shared workspace rules.",
      "SOUL.md": "Helpful assistant.",
      "MEMORY.md": "Secret DM-only memory.",
    });

    const result = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:steer-1",
      sessionId: "sess-unknown",
      promptText: "Steer update?",
      meta: createMeta({ cwd: workspaceDir }),
      workspaceDir,
    });

    expect(result.injectedBootstrap).toBe(true);
    expect(result.promptText).toContain("Shared workspace rules.");
    expect(result.promptText).toContain("Helpful assistant.");
    expect(result.promptText).not.toContain("Secret DM-only memory.");
    expect(result.promptText).not.toContain("MEMORY.md");
  });

  it("uses the caller-provided workspaceDir without falling back to stale meta.cwd", async () => {
    const staleDir = await createWorkspace({
      "SOUL.md": "Stale workspace instructions.",
    });
    const resolvedDir = await createWorkspace({
      "SOUL.md": "Resolved workspace instructions.",
    });

    const result = await prepareAcpTurnPromptContext({
      cfg,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      chatType: "direct",
      promptText: "Hello",
      meta: createMeta({
        cwd: staleDir,
      }),
      workspaceDir: resolvedDir,
    });

    expect(result.workspaceDir).toBe(resolvedDir);
    expect(result.promptText).toContain("Resolved workspace instructions.");
    expect(result.promptText).not.toContain("Stale workspace instructions.");
  });

  it("tracks in-memory bootstrap fingerprints per session lifecycle identity", () => {
    const baseIdentity = {
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      sessionId: "sess-1",
      lifecycleRevision: "rev-1",
      runtimeSessionName: "acp-session-1",
      agentSessionId: "agent-session-1",
    };

    expect(readAcpPromptBootstrapFingerprint(baseIdentity)).toBeUndefined();

    recordAcpPromptBootstrapFingerprint(baseIdentity, "fp-1");
    expect(readAcpPromptBootstrapFingerprint(baseIdentity)).toBe("fp-1");
    expect(
      readAcpPromptBootstrapFingerprint({
        ...baseIdentity,
        lifecycleRevision: "rev-2",
      }),
    ).toBeUndefined();
    expect(
      readAcpPromptBootstrapFingerprint({
        ...baseIdentity,
        agentSessionId: "agent-session-2",
      }),
    ).toBeUndefined();
  });
});

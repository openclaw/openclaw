import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { closeAuthProfileReadPool } from "../auth-profiles/sqlite.js";
import type { EmbeddedAgentRunResult } from "../embedded-agent.js";
import {
  makeRunAgentAttemptParams,
  makeSessionEntry,
  saveTestAuthProfiles,
} from "./attempt-execution.cli.test-support.js";
import { runAgentAttempt } from "./attempt-execution.js";

const runEmbeddedAgent = vi.hoisted(() => vi.fn());
vi.mock(import("../embedded-agent.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  runEmbeddedAgent,
}));

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "command-fallback-account-"));
  runEmbeddedAgent
    .mockReset()
    .mockResolvedValue({ meta: { durationMs: 1 } } satisfies EmbeddedAgentRunResult);
});
afterEach(async () => {
  closeAuthProfileReadPool({ kind: "root", rootPath: root });
  await cleanupSessionStateForTest({ stateDir: root });
  await fs.rm(root, { recursive: true, force: true });
  clearRuntimeConfigSnapshot();
});

it.each([
  { origin: "command-origin", source: "user", expected: "command-backup:named" },
  { origin: "command-backup", source: "user", expected: "command-backup:selected" },
  { origin: "command-backup", source: "auto", expected: "command-backup:named" },
] as const)(
  "dispatches a named fallback with a $source account from $origin without changing the session",
  async ({ origin, source, expected }) => {
    const provider = "command-backup";
    const selected = `${origin}:selected`;
    const named = `${provider}:named`;
    saveTestAuthProfiles(root, {
      [selected]: { type: "token", provider: origin, token: "synthetic-selected" },
      [named]: { type: "token", provider, token: "synthetic-named" },
    });
    const sessionEntry = makeSessionEntry("command-fallback", {
      providerOverride: origin,
      modelOverride: "primary",
      authProfileOverride: selected,
      authProfileOverrideSource: source,
    });
    const original = structuredClone(sessionEntry);
    const params = makeRunAgentAttemptParams({
      agentDir: root,
      workspaceDir: root,
      sessionKey: "agent:main:command-fallback",
      sessionEntry,
      providerOverride: provider,
      originalProvider: origin,
      authProfileProvider: origin,
      modelOverride: "backup",
      configuredAuthProfileId: named,
      isFallbackRetry: true,
      sessionHasHistory: true,
      cfg: {
        plugins: { enabled: false },
        agents: {
          defaults: { models: { [`${provider}/backup`]: { agentRuntime: { id: "openclaw" } } } },
        },
        models: {
          providers: {
            [provider]: {
              api: "openai-completions",
              baseUrl: "https://command-backup.invalid/v1",
              models: [],
            },
          },
        },
      },
    });
    setRuntimeConfigSnapshot(params.cfg);
    await runAgentAttempt(params);
    expect(runEmbeddedAgent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        provider,
        model: "backup",
        authProfileId: expected,
        authProfileIdSource: "user",
      }),
    );
    expect(sessionEntry).toEqual(original);
  },
);

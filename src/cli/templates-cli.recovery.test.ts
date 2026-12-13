import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resetConfigRuntimeState } from "../config/config.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { initializationScopeForAgent } from "../config/sessions/template-initialization-recovery.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { useLocalStateOwnerFixture } from "./local-state-owner.fixture.test-support.js";
import { runTemplatesResetCommand } from "./templates-cli.recovery.js";

describe("templates reset", () => {
  const fixture = useLocalStateOwnerFixture();

  async function seedPending(input: {
    templateSetup?: InternalSessionEntry["templateSetup"];
    templateInitialization?: InternalSessionEntry["templateInitialization"];
  }): Promise<{
    config: OpenClawConfig;
    scope: ReturnType<typeof initializationScopeForAgent>;
  }> {
    const workspace = path.join(path.dirname(process.env.OPENCLAW_STATE_DIR!), "workspace");
    const config = {
      ...fixture.config,
      agents: { entries: { worker: { workspace } } },
    } as OpenClawConfig;
    await fs.writeFile(process.env.OPENCLAW_CONFIG_PATH!, JSON.stringify(config));
    resetConfigRuntimeState();
    const scope = initializationScopeForAgent(config, "worker");
    const entry = {
      sessionId: "pending-template-session",
      updatedAt: Date.now(),
      initializationPending: true,
      templateInitialization: input.templateInitialization ?? {
        source: { packageName: "@fixture/template", version: "1.0.0" },
        agentConfig: {},
        workspaceIdentity: "workspace-identity",
      },
      ...(input.templateSetup ? { templateSetup: input.templateSetup } : {}),
    } as InternalSessionEntry;
    await patchSessionEntryCore(scope, () => entry, {
      fallbackEntry: entry,
      replaceEntry: true,
      skipMaintenance: true,
    });
    return { config, scope };
  }

  it("clears a malformed orphan offline", async () => {
    const { scope } = await seedPending({ templateInitialization: {} });

    await runTemplatesResetCommand("worker", { yes: true });

    const cleared = await readSessionEntryReadOnlyInWorker(scope);
    expect(cleared?.initializationPending).toBeUndefined();
    expect(cleared?.templateInitialization).toBeUndefined();
  });

  it("refuses an admission checkpoint that Retry can still resume", async () => {
    const { scope } = await seedPending({});

    await runTemplatesResetCommand("worker", { yes: true });

    const retained = await readSessionEntryReadOnlyInWorker(scope);
    expect(retained?.initializationPending).toBe(true);
    expect(retained?.templateInitialization).toBeTruthy();
  });

  it("leaves a resumable setup untouched", async () => {
    const { scope } = await seedPending({
      templateSetup: {
        source: { packageName: "@fixture/template", version: "1.0.0" },
        report: { failures: [], mcpServers: [] },
        dependenciesPending: true,
      },
    });

    await runTemplatesResetCommand("worker", { yes: true });

    const retained = await readSessionEntryReadOnlyInWorker(scope);
    expect(retained?.initializationPending).toBe(true);
    expect(retained?.templateSetup).toBeTruthy();
  });
});

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { useSandboxRegistryState } from "../../src/agents/sandbox/registry.test-support.js";
import { resolveRuntimeWorkerThreadExecArgv } from "../../src/infra/runtime-worker-url.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { setupMxcWorkspace } from "./mxc-autoreview.test-support.js";

const state = useSandboxRegistryState("mxc-autoreview-owner-");

it("lets a nested reviewer verify the live Gateway owner and read its configured model", async () => {
  await using resources = new AsyncDisposableStack();
  await setupMxcWorkspace(resources, state.root);
  const config = path.join(state.root, "openclaw.json");
  const model = "fixture/admitted-reviewer";
  await fs.writeFile(
    config,
    JSON.stringify({ agents: { defaults: { model: { primary: model } } } }),
  );

  const verifier = new URL("../../src/infra/sqlite-live-owner.ts", import.meta.url);
  const reader = new URL("../../src/commands/agent-exec-input.ts", import.meta.url);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      ...resolveRuntimeWorkerThreadExecArgv(verifier),
      "--input-type=module",
      "--eval",
      `const [verifier, reader, db, config] = process.argv.slice(1);
     const { hasVerifiedLiveSqliteOwner } = await import(verifier);
     const { resolveExecBaseConfig } = await import(reader);
     const verified = hasVerifiedLiveSqliteOwner(db);
     const base = await resolveExecBaseConfig({ config });
     process.stdout.write(JSON.stringify({ verified, model: base.agents.defaults.model.primary }));`,
      verifier.href,
      reader.href,
      resolveOpenClawStateSqlitePath(),
      config,
    ],
    { timeout: 30_000, maxBuffer: 64_000 },
  );
  expect(JSON.parse(stdout)).toEqual({ verified: true, model });
}, 45_000);

import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearInternalHooks, registerInternalHook } from "../hooks/internal-hooks.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveBootstrapFilesForRun } from "./bootstrap-files.js";
import { createRemoteShellSandboxFsBridge } from "./sandbox/remote-fs-bridge.js";
import { createLocalRemoteShellScriptRunner } from "./sandbox/remote-fs-bridge.test-helpers.js";
import { createSandboxTestContext } from "./sandbox/test-fixtures.js";
import { registerAgentWorkspaceAccess } from "./workspace-access.js";
import { resetLegacyWorkspaceStateCheckForTest } from "./workspace-legacy-state.test-support.js";
import { loadExtraBootstrapFilesWithDiagnostics } from "./workspace.js";

let testState: Awaited<ReturnType<typeof createOpenClawTestState>> | undefined;
let workspaceDir: string;
let remoteDir: string;
let release: (() => void) | undefined;

function bindRemote(bridge = createRemoteBridge()) {
  release = registerAgentWorkspaceAccess(workspaceDir, { bridge });
  return release;
}

function createRemoteBridge() {
  return createRemoteShellSandboxFsBridge({
    sandbox: createSandboxTestContext({
      overrides: { workspaceDir, agentWorkspaceDir: workspaceDir },
    }),
    runtime: {
      remoteWorkspaceDir: remoteDir,
      remoteAgentWorkspaceDir: remoteDir,
      runRemoteShellScript: createLocalRemoteShellScriptRunner(),
    },
  });
}

const resolveFiles = (params: Partial<Parameters<typeof resolveBootstrapFilesForRun>[0]> = {}) =>
  resolveBootstrapFilesForRun({ workspaceDir, ...params });
const profileDir = (root: string, id: string) => path.join(root, "users", id);
async function write(root: string, name: string, content: string) {
  const file = path.join(root, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

describe.runIf(process.platform !== "win32")("remote bootstrap read provenance", () => {
  beforeEach(async () => {
    clearInternalHooks();
    release = undefined;
    resetLegacyWorkspaceStateCheckForTest();
    testState = await createOpenClawTestState({ layout: "state-only" });
    workspaceDir = testState.workspaceDir;
    remoteDir = testState.path("remote");
    await fs.mkdir(remoteDir);
  });

  afterEach(async () => {
    release?.();
    clearInternalHooks();
    closeOpenClawStateDatabaseForTest();
    resetLegacyWorkspaceStateCheckForTest();
    await testState?.cleanup();
    testState = undefined;
  });

  it("selects personal files from the bound workspace and rejects remote profile aliases", async () => {
    const alice = ensureProfileForEmail("alice@example.test");
    const bob = ensureProfileForEmail("bob@example.test");
    await write(profileDir(workspaceDir, alice.id), "USER.md", "Local decoy");
    await write(profileDir(remoteDir, alice.id), "USER.md", "Remote Alice");
    await fs.symlink(profileDir(remoteDir, alice.id), profileDir(remoteDir, bob.id), "junction");
    bindRemote();
    const files = await resolveFiles({ bootstrapUserProfileId: alice.id });
    expect(files.filter((file) => file.name === "USER.md").map((file) => file.content)).toEqual([
      "Remote Alice",
    ]);
    const aliased = await resolveFiles({ bootstrapUserProfileId: bob.id });
    expect(aliased.some((file) => file.content === "Remote Alice")).toBe(false);
  });

  it("finds bootstrap files in large remote directories just as it does locally", async () => {
    await write(remoteDir, "AGENTS.md", "Instructions");
    for (let start = 0; start < 4100; start += 100) {
      await Promise.all(
        Array.from({ length: 100 }, (_, offset) =>
          fs.writeFile(path.join(remoteDir, `${start + offset}.txt`), ""),
        ),
      );
    }
    const local = await loadExtraBootstrapFilesWithDiagnostics(remoteDir, ["*.md"]);
    expect(local.files).toMatchObject([{ name: "AGENTS.md", content: "Instructions" }]);
    bindRemote();
    const remote = await loadExtraBootstrapFilesWithDiagnostics(workspaceDir, ["*.md"]);
    expect(remote).toMatchObject({
      diagnostics: [],
      files: [{ name: "AGENTS.md", content: "Instructions" }],
    });
  });

  it("rejects remote context revoked during a hook", async () => {
    await write(remoteDir, "USER.md", "Harness profile");
    const revoke = bindRemote();
    registerInternalHook("agent:bootstrap", async () => {
      await Promise.resolve();
      revoke();
    });
    await expect(resolveFiles({ config: {}, agentId: "main" })).rejects.toThrow(/changed|stopped/);
  });
});

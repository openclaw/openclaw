import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { setEmbeddedMode } from "../../infra/embedded-mode.js";
import {
  EmbeddedPluginApprovalBroker,
  setEmbeddedPluginApprovalBroker,
} from "../../infra/embedded-plugin-approval-broker.js";
import { useStateDatabaseTempDirs } from "../../test-utils/state-database-temp-dirs.js";
import { git, initializeGitFixture } from "../worktrees/git-fixture.test-support.js";
import { closePluginTestAdmissions, createExecution } from "./execute-plugin.test-support.js";
import { prepareCliWorktreeCapability } from "./worktree-capability.js";

const directories = useStateDatabaseTempDirs();
afterEach(() => {
  setEmbeddedPluginApprovalBroker(null);
  setEmbeddedMode(false);
  closePluginTestAdmissions();
  vi.unstubAllEnvs();
});

it("uses a reusable task/repository/destination grant and refuses stale or foreign operations", async () => {
  const root = directories.make("cli-worktree-capability-");
  const repo = await fs.realpath(await initializeGitFixture(root, "repo", "README.md", "base\n"));
  const other = await fs.realpath(
    await initializeGitFixture(root, "other", "README.md", "other\n"),
  );
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const { context, admission } = await createExecution({ config: { worktreeAcceleration: false } });
  context.cwd = context.workspaceDir = repo;
  context.backendResolved.pluginId = "anthropic";
  const controller = new AbortController();
  let decision: "allow-once" | "deny" = "deny";
  const requests: string[] = [];
  const broker = new EmbeddedPluginApprovalBroker((event) => {
    if (event.event === "plugin.approval.requested") {
      requests.push(event.payload.request.description);
      broker.resolve(event.payload.id, decision);
    }
  });
  setEmbeddedMode(true);
  setEmbeddedPluginApprovalBroker(broker);
  const makeCapability = () =>
    prepareCliWorktreeCapability({
      context,
      signal: controller.signal,
      onPendingApproval: () => {},
    });
  const owner = makeCapability();
  const capability = owner.capability;
  await expect(capability.create({ repository: repo, name: "allowed" })).rejects.toThrow(
    "Denied by user",
  );
  expect(await git(repo, "for-each-ref", "--format=%(refname)", "refs/heads/openclaw/")).toBe("");
  decision = "allow-once";
  const created = await capability.create({ repository: repo, name: "allowed" });
  expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
  expect(await capability.create({ repository: repo, name: "allowed" })).toEqual(created);
  expect(await makeCapability().capability.create({ repository: repo, name: "allowed" })).toEqual(
    created,
  );
  expect(requests).toHaveLength(2);
  expect(requests[1]).toContain(created.path);
  await expect(capability.create({ repository: other, name: "foreign" })).rejects.toThrow(
    "outside this task",
  );
  await expect(capability.remove({ path: other })).rejects.toThrow("outside this task");
  expect(requests).toHaveLength(2);
  const originalEntry = context.params.sessionEntry;
  context.params.sessionEntry = {
    sessionId: context.params.sessionId,
    updatedAt: 0,
    ...originalEntry,
    execHost: "node",
  };
  const remoteCapability = makeCapability().capability;
  context.params.sessionEntry = originalEntry;
  await expect(remoteCapability.create({ repository: repo, name: "remote" })).rejects.toThrow(
    "selected worker",
  );
  await fs.writeFile(path.join(created.path, "README.md"), "retained work\n");
  expect(await capability.remove({ path: created.path })).toEqual({ removed: false });
  expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("retained work\n");
  admission.close();
  await expect(capability.create({ repository: repo, name: "late" })).rejects.toThrow(
    "no longer active",
  );
  await expect(capability.remove({ path: created.path })).rejects.toThrow("no longer active");
  await owner.settle();
  expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("retained work\n");
});

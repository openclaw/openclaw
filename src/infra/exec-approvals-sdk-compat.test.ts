import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  loadExecApprovals,
  loadExecApprovalsReadOnlyAsync,
  readExecApprovalsSnapshot,
  readExecApprovalsSnapshotAsync,
  type ExecApprovalsFile,
} from "../plugin-sdk/exec-approvals-runtime.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { evaluateShellAllowlistWithAuthorization } from "./exec-approvals-allowlist.js";
import { updateExecApprovals } from "./exec-approvals-store.js";
import { buildAuthorizedShellCommandFromPlan } from "./exec-authorization-render.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    vi.unstubAllEnvs();
    cleanup();
  }),
);

beforeEach(async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("openclaw-sdk-approval-compat-"));
  openOpenClawStateDatabase();
  await updateExecApprovals({
    update: {
      kind: "replace",
      file: {
        version: 1,
        defaults: { security: "allowlist" },
        agents: { main: { allowlist: [{ id: "initial", pattern: "/usr/bin/echo" }] } },
      },
    },
  });
});

const readers: { name: string; read: () => ExecApprovalsFile | Promise<ExecApprovalsFile> }[] = [
  { name: "deprecated loadExecApprovals", read: loadExecApprovals },
  { name: "deprecated readExecApprovalsSnapshot", read: () => readExecApprovalsSnapshot().file },
  {
    name: "readExecApprovalsSnapshotAsync",
    read: async () => (await readExecApprovalsSnapshotAsync()).file,
  },
];

it.each(readers)(
  "lets SDK callers edit and save $name without mutating live policy",
  async ({ read }) => {
    const retained = await loadExecApprovalsReadOnlyAsync();
    const draft = await read();
    draft.defaults!.security = "deny";
    draft.agents!.main!.allowlist![0]!.pattern = "/usr/bin/printf";
    draft.agents!.main!.allowlist!.push({ id: "added", pattern: "/usr/bin/true" });

    expect(await loadExecApprovalsReadOnlyAsync()).toBe(retained);
    expect(retained.defaults?.security).toBe("allowlist");
    expect(retained.agents?.main?.allowlist).toEqual([{ id: "initial", pattern: "/usr/bin/echo" }]);

    await updateExecApprovals({ update: { kind: "replace", file: draft } });
    const saved = await read();
    expect(saved.defaults?.security).toBe("deny");
    expect(saved.agents?.main?.allowlist).toEqual([
      { id: "initial", pattern: "/usr/bin/printf" },
      { id: "added", pattern: "/usr/bin/true" },
    ]);
    expect(retained.defaults?.security).toBe("allowlist");
  },
);

it.skipIf(process.platform === "win32").each([
  ["command true && /bin/pwd", "allowlist", 0],
  ["cd ./missing-subdir || /bin/pwd", "safeBuiltins", 0],
  ['"cd" /dev/null || /bin/pwd', "safeBuiltins", 0],
  ["cd /dev/null || ! /bin/pwd", "safeBuiltins", 1],
] as const)("runs a saved v1 directory grant with %s", async (command, firstMatch, status) => {
  // Frozen pre-change record for /bin/pwd without arguments in /tmp.
  await updateExecApprovals({
    update: {
      kind: "replace",
      file: {
        version: 1,
        agents: {
          main: {
            allowlist: [
              { pattern: "**/true" },
              {
                pattern: "**/pwd",
                source: "allow-always",
                argPattern:
                  "sha256:cwd-argv:v1:228bb99df892c8b9d3665ea681772168d500cd289b648a6241036d9b010c2310",
              },
            ],
          },
        },
      },
    },
  });
  await closeOpenClawStateDatabaseAsync();
  openOpenClawStateDatabase();
  const saved = await loadExecApprovalsReadOnlyAsync();
  const result = await evaluateShellAllowlistWithAuthorization({
    command: command.replace("missing-subdir", () => `missing-${randomUUID()}`),
    cwd: "/tmp",
    env: { PATH: "/bin" },
    enforceDirectoryAtLaunch: true,
    safeBins: new Set(),
    allowlist: saved.agents?.main?.allowlist ?? [],
  });
  expect(result.segmentSatisfiedBy).toEqual([firstMatch, "allowlist"]);
  const rendered = buildAuthorizedShellCommandFromPlan({
    plan: expectDefined(result.authorizationPlan, "expected shell plan"),
    mode: "enforced",
    segmentSatisfiedBy: result.segmentSatisfiedBy,
  });
  if (!rendered.ok) {
    throw new Error(rendered.reason);
  }
  const run = spawnSync("/bin/sh", ["-c", rendered.command], { cwd: "/tmp", encoding: "utf8" });
  expect(run.stdout.trim()).toBe(realpathSync("/tmp"));
  expect(run.status).toBe(status);
});

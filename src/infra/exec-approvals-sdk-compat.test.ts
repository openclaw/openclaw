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
import { buildCwdBoundHashedArgPattern } from "./exec-command-resolution.js";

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

it.skipIf(process.platform === "win32")(
  "reuses a stored v1 grant only in its approved directory",
  async () => {
    const grant = {
      pattern: "**/pwd",
      source: "allow-always" as const,
      argPattern:
        "sha256:cwd-argv:v1:228bb99df892c8b9d3665ea681772168d500cd289b648a6241036d9b010c2310",
    };
    await updateExecApprovals({
      update: { kind: "replace", file: { version: 1, agents: { main: { allowlist: [grant] } } } },
    });
    await closeOpenClawStateDatabaseAsync();
    openOpenClawStateDatabase();
    const saved = await loadExecApprovalsReadOnlyAsync();
    const allowlist = saved.agents?.main?.allowlist ?? [];
    expect(allowlist).toMatchObject([grant]);
    for (const [cwd, expected] of [
      ["/tmp", true],
      ["/", false],
    ] as const) {
      const result = await evaluateShellAllowlistWithAuthorization({
        command: "/bin/pwd",
        cwd,
        allowlist,
        safeBins: new Set(),
      });
      expect(result.allowlistSatisfied).toBe(expected);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "replaces a folded v1 approval with a literal POSIX directory approval across reloads",
  async () => {
    const cwd = "/workspace/project\\build";
    const grant = { pattern: "**/pwd", source: "allow-always" as const };
    const saveAndReload = async (argPattern: string) => {
      const file = {
        version: 1 as const,
        agents: { main: { allowlist: [{ ...grant, argPattern }] } },
      };
      await updateExecApprovals({ update: { kind: "replace", file } });
      await closeOpenClawStateDatabaseAsync();
      openOpenClawStateDatabase();
      const saved = await loadExecApprovalsReadOnlyAsync();
      const allowlist = saved.agents?.main?.allowlist ?? [];
      expect(allowlist).toMatchObject([{ ...grant, argPattern }]);
      return async (dir: string) =>
        (
          await evaluateShellAllowlistWithAuthorization({
            command: "/bin/pwd",
            cwd: dir,
            allowlist,
            safeBins: new Set(),
          })
        ).allowlistSatisfied;
    };
    // Fixed pre-upgrade v1 value for /bin/pwd with the folded directory spelling.
    const beforeRenewal = await saveAndReload(
      "sha256:cwd-argv:v1:e0f90ea073a80ae009aa4e171b3ca30362c579794f696ec1b4c627d36afc970a",
    );
    expect(await beforeRenewal("/workspace/project/build")).toBe(true);
    expect(await beforeRenewal(cwd)).toBe(false);
    const afterRenewal = await saveAndReload(buildCwdBoundHashedArgPattern(["/bin/pwd"], cwd));
    expect(await afterRenewal(cwd)).toBe(true);
    expect(await afterRenewal("/workspace/project/build")).toBe(false);
  },
);

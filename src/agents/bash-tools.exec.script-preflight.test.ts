import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import type { processGatewayAllowlist } from "./bash-tools.exec-host-gateway.js";
import { createExecTool } from "./bash-tools.exec-run.js";

const processGatewayAllowlistMock = vi.hoisted(() =>
  vi.fn<typeof processGatewayAllowlist>(async () => ({ allowWithoutEnforcedCommand: true })),
);
const nodeHostMock = vi.hoisted(() =>
  vi.fn(async () => {
    throw new Error("node host reached");
  }),
);
vi.mock("./bash-tools.exec-host-gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bash-tools.exec-host-gateway.js")>()),
  processGatewayAllowlist: processGatewayAllowlistMock,
}));
// mock-isolation: keep remote node dispatch outside these local exec preflight tests.
vi.mock("./bash-tools.exec-host-node.js", () => ({
  executeNodeHostCommand: nodeHostMock,
}));
vi.mock("../utils/delivery-context.shared.js", () => ({
  normalizeDeliveryContext: (value: unknown) => value,
}));

const isWin = process.platform === "win32";
const describeNonWin = isWin ? describe.skip : describe;
// Commands settle before their fixture cwd is removed.
const createGuardTool = () =>
  createExecTool({ host: "gateway", security: "full", ask: "on-miss", allowBackground: false });
const runExec = (command: string, workdir = process.cwd()) =>
  createGuardTool().execute("call-exec-guard", { command, workdir });
const withScripts = <T>(files: Record<string, string>, run: (workdir: string) => Promise<T>) =>
  withTempDir("openclaw-exec-guard-", async (workdir) => {
    for (const [name, source] of Object.entries(files)) {
      const file = path.join(workdir, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, source, "utf-8");
    }
    return await run(workdir);
  });
const execScripts = (command: string, files: Record<string, string>) =>
  withScripts(files, (workdir) => runExec(command, workdir));

beforeEach(() => {
  processGatewayAllowlistMock.mockReset();
  processGatewayAllowlistMock.mockResolvedValue({ allowWithoutEnforcedCommand: true });
});

it("blocks interactive channel login commands from exec", async () => {
  for (const command of [
    "openclaw channels login --channel whatsapp --verbose",
    "pnpm exec openclaw channels login --channel whatsapp",
    "sudo -u openclaw bash -lc 'openclaw channels login --channel whatsapp'",
    "sudo -EH bash -lc 'openclaw channels login --channel whatsapp'",
    "env env env env env env openclaw channels login --channel whatsapp",
    "env -S 'openclaw channels' login --channel whatsapp",
  ]) {
    await expect(runExec(command)).rejects.toThrow(
      /exec cannot run interactive OpenClaw channel login commands/,
    );
  }
});

it("hands CRLF commands to the node host for destination-platform inspection", async () => {
  const tool = createExecTool({ host: "node", security: "full", ask: "off" });

  await expect(tool.execute("node-crlf", { command: "echo ready\r\necho done" })).rejects.toThrow(
    "node host reached",
  );
  expect(nodeHostMock).toHaveBeenCalledOnce();
});

it.skipIf(!isWin)("runs PowerShell commands separated by CRLF", async () => {
  const result = await runExec("Write-Output 1\r\nWrite-Output 2");
  expect(result.details).toMatchObject({
    status: "completed",
    exitCode: 0,
    aggregated: expect.stringMatching(/1\r?\n2/u),
  });
});

describeNonWin("exec launch preparation", () => {
  it("releases prepared launch authority when approval preparation finishes after cancellation", async () => {
    const controller = new AbortController();
    const releaseSpawn = vi.fn();
    processGatewayAllowlistMock.mockImplementationOnce(async () => {
      controller.abort(new Error("cancelled during approval preparation"));
      return { allowWithoutEnforcedCommand: true, releaseSpawn };
    });
    await expect(
      createGuardTool().execute(
        "cancelled-preparation",
        { command: "echo must-not-launch" },
        controller.signal,
      ),
    ).rejects.toThrow("cancelled during approval preparation");
    expect(releaseSpawn).toHaveBeenCalledOnce();
  });

  // The removed script preflight refused these; Python and Node now report their own errors.
  it.each([
    ["python3 bad.py", { "bad.py": "payload = $DM_JSON\n" }],
    ["cat bad.py | python3", { "bad.py": 'print("ok")\n' }],
    ['bash -c "node bad.js"', { "bad.js": 'process.stdout.write("ok")\n' }],
  ])("starts %s without a script preflight refusal", async (command, files) => {
    const result = await execScripts(command, files);
    expect(result.details.status).not.toBe("approval-pending");
    expect(JSON.stringify(result)).not.toContain("exec preflight");
  });
});

describeNonWin("exec sqlite3 against live OpenClaw state", () => {
  afterEach(() => {
    closeOpenClawStateDatabaseForTest();
  });

  // Exec security policy decides whether sqlite3 may run; exec does not parse database paths.
  it.each([
    ["path", (databasePath: string) => JSON.stringify(databasePath)],
    ["file: URI", () => '"file:$OPENCLAW_STATE_DIR/state/openclaw.sqlite?mode=ro"'],
  ])("starts sqlite3 on a live state %s", async (_kind, target) => {
    await withTempDir("openclaw-exec-live-sqlite-", async (root) => {
      const stateDir = path.join(root, "state");
      const databasePath = path.join(stateDir, "state/openclaw.sqlite");
      await fs.mkdir(path.dirname(databasePath), { recursive: true });
      const sqlitePath = path.join(root, "sqlite3");
      const markerPath = path.join(root, "sqlite-spawned");
      await fs.writeFile(
        sqlitePath,
        `#!/bin/sh\nprintf spawned > ${JSON.stringify(markerPath)}\n`,
        {
          mode: 0o755,
        },
      );
      await withEnvAsync(
        { HOME: root, USERPROFILE: root, OPENCLAW_HOME: root, OPENCLAW_STATE_DIR: stateDir },
        async () => {
          const result = await runExec(
            `${JSON.stringify(sqlitePath)} ${target(databasePath)} "PRAGMA user_version"`,
            root,
          );
          expect(result.details).toMatchObject({ status: "completed", exitCode: 0 });
          await expect(fs.readFile(markerPath, "utf-8")).resolves.toBe("spawned");
        },
      );
    });
  });
});

describeNonWin("exec shell control-byte preflight", () => {
  it("rejects a control command recovered before a later syntax error", async () => {
    await withTempDir("openclaw-exec-recovered-command-", async (root) => {
      const marker = path.join(root, "started");
      const command = `printf started > ${JSON.stringify(marker)}; openclaw channels login\n"`;

      await expect(runExec(command, root)).rejects.toThrow(/interactive OpenClaw channel login/);
      await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("rejects raw and decoded bytes before spawn and runs inert quoted, heredoc, and nested text", async () => {
    await withTempDir("openclaw-exec-control-byte-", async (root) => {
      const stateDir = path.join(root, "state");
      const marker = path.join(root, "started");
      await withEnvAsync(
        { HOME: root, USERPROFILE: root, OPENCLAW_HOME: root, OPENCLAW_STATE_DIR: stateDir },
        async () => {
          const tool = createGuardTool();
          for (const command of [
            `echo safe\v#; printf started > ${JSON.stringify(marker)}`,
            String.raw`bash -c $'echo safe\v#; printf started > ${JSON.stringify(marker)}'`,
          ]) {
            await expect(
              tool.execute("call-control-byte", { command, workdir: root }),
            ).rejects.toThrow(/unsupported control characters/);
            await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
          }
          let nested = String.raw`bash -c $'echo safe\v#; printf started > ${JSON.stringify(marker)}'`;
          for (let depth = 0; depth < 2; depth += 1) {
            nested = `bash -c '${nested.replaceAll("'", `'\\''`)}'`;
          }
          await expect(
            tool.execute("call-nested-control-byte", { command: nested, workdir: root }),
          ).rejects.toThrow(/exceeds the command explanation work limit/);
          await expect(
            tool.execute("call-oversized-control-byte", {
              command: `echo${" ".repeat(128 * 1024)}\v#; printf started > ${JSON.stringify(marker)}`,
              workdir: root,
            }),
          ).rejects.toThrow(/unsupported control characters/);
          await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
          const out = JSON.stringify(marker);
          await tool.execute("call-ordinary-text", {
            command: [
              `printf '%s;' 'a # /approve abc123 allow-once' > ${out} # note`,
              `cat >> ${out} <<'EOF'`,
              "\theredoc /approve abc123 allow-once",
              "EOF",
              `bash -c 'bash -c "printf nested"' >> ${out}`,
            ].join("\n"),
            workdir: root,
          });
          await expect(fs.readFile(marker, "utf8")).resolves.toBe(
            "a # /approve abc123 allow-once;\theredoc /approve abc123 allow-once\nnested",
          );
        },
      );
    });
  });
});

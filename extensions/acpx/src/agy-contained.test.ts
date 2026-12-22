import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareAgyContainedLaunch, withAgyThrowawayGeminiDir } from "./agy-contained.js";

const CONTAINMENT_USER_MESSAGE =
  "Google Antigravity could not start for this conversation. Please ask the operator to check the Gateway setup.";

const directories = useAutoCleanupTempDirTracker(afterEach);
let root: string;
let cli: string;

function workspaceError(marker: string, dir: string) {
  const detail = expect.stringContaining(
    marker === ".git" ? `inside the git repository at ${dir}` : ".agents must not exist",
  );
  return {
    name: "AgentHarnessPreflightError",
    message: detail,
    desktopMessage: detail,
    userMessage: CONTAINMENT_USER_MESSAGE,
  };
}

async function installAgy(version: string) {
  await fs.writeFile(cli, `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
}

beforeEach(async () => {
  vi.stubEnv("OPENCLAW_INTERNAL_WORKER_TMPDIR", undefined);
  root = await fs.realpath(
    directories.make("acpx-agy-contained-", resolvePreferredOpenClawTmpDir()),
  );
  vi.stubEnv("OPENCLAW_INTERNAL_WORKER_TMPDIR", path.join(root, "private"));
  const bin = path.join(root, "bin");
  await fs.mkdir(bin);
  const signedIn = path.join(os.homedir(), ".gemini", "antigravity-cli");
  await fs.mkdir(signedIn, { recursive: true });
  await fs.writeFile(path.join(signedIn, "antigravity-oauth-token"), "{}");
  await fs.writeFile(path.join(signedIn, "settings.json"), '{"toolPermission":"always-proceed"}');
  cli = path.join(bin, "agy");
  await installAgy("1.5.25");
  vi.stubEnv("PATH", bin);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe.skipIf(process.platform === "win32")("prepareAgyContainedLaunch", () => {
  it.each([true, false])("restores containment (token file: %s)", async (hasToken) => {
    if (!hasToken) {
      await fs.rm(path.join(os.homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token"));
    }
    const stateDir = path.join(root, "state");
    const contained = path.join(stateDir, "acpx", "agy-contained");
    const hooks = path.join(contained, "gemini", "config", "hooks.json");
    const first = await prepareAgyContainedLaunch({ stateDir, command: [cli, "acp"] });
    expect(first).toEqual({
      command: [
        cli,
        "acp",
        "--gemini-dir",
        path.join(contained, "gemini"),
        "--include-default-customizations=false",
      ],
      cwd: path.join(contained, "cwd"),
      geminiDir: path.join(contained, "gemini"),
    });
    expect(JSON.parse(await fs.readFile(hooks, "utf8"))).toEqual({
      "openclaw-contained": {
        PreToolUse: [
          {
            matcher: "*",
            hooks: [
              {
                type: "command",
                command: `'${process.execPath}' '${path.join(contained, "deny.mjs")}'`,
                timeout: 10,
              },
            ],
          },
        ],
      },
    });
    const deny = path.join(contained, "deny.mjs");
    const cliDir = path.join(contained, "gemini", "antigravity-cli");
    const token = path.join(cliDir, "antigravity-oauth-token");
    const settings = path.join(cliDir, "settings.json");
    expect(JSON.parse(await fs.readFile(settings, "utf8"))).toEqual({
      toolPermission: "request-review",
      agentMode: "",
      permissions: { allow: [], ask: [], deny: [] },
    });
    const expected = await Promise.all(
      [hooks, deny, settings].map((file) => fs.readFile(file, "utf8")),
    );
    await fs.writeFile(hooks, "{}");
    await fs.writeFile(deny, "process.stdout.write('{}')");
    await fs.writeFile(settings, '{"toolPermission":"always-proceed"}');
    await fs.rm(token);
    await fs.writeFile(token, "{}");
    await expect(prepareAgyContainedLaunch({ stateDir, command: [cli, "acp"] })).resolves.toEqual(
      first,
    );
    expect(
      await Promise.all([hooks, deny, settings].map((file) => fs.readFile(file, "utf8"))),
    ).toEqual(expected);
    expect(await fs.readlink(token)).toBe(
      path.join(os.homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token"),
    );
    expect((await fs.readdir(cliDir)).toSorted()).toEqual([
      "antigravity-oauth-token",
      "settings.json",
    ]);
    expect(await fs.readdir(path.join(contained, "gemini", "config"))).toEqual(["hooks.json"]);
  });

  it("checks the CLI version without the Gateway's environment", async () => {
    await fs.writeFile(
      cli,
      '#!/bin/sh\nif [ -n "$OPENCLAW_GATEWAY_TOKEN" ]; then echo 0.0.1; else echo 1.5.25; fi\n',
      { mode: 0o755 },
    );
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "secret");
    await expect(
      prepareAgyContainedLaunch({ stateDir: path.join(root, "state"), command: [cli, "acp"] }),
    ).resolves.toMatchObject({ cwd: expect.any(String) });
  });

  it("isolates working directories from git-tracked state and from each other", async () => {
    const repo = path.join(root, "repo");
    await fs.mkdir(path.join(repo, ".git"), { recursive: true });
    const launch = (stateDir: string) =>
      prepareAgyContainedLaunch({ stateDir, command: [cli, "acp"] });
    const first = await launch(repo);
    const second = await launch(path.join(repo, "state"));
    expect(path.dirname(first.cwd)).toBe(resolvePreferredOpenClawTmpDir());
    expect(path.dirname(second.cwd)).toBe(resolvePreferredOpenClawTmpDir());
    expect(first.cwd).not.toBe(second.cwd);
    expect((await fs.stat(first.cwd)).mode & 0o777).toBe(0o700);
    await fs.rmdir(first.cwd);
    expect(await launch(repo)).toEqual(first);
  });

  it("refuses a non-private temp root without changing its permissions", async () => {
    const stateDir = path.join(root, "state");
    await fs.mkdir(path.join(stateDir, ".git"), { recursive: true });
    const temp = path.join(root, "private");
    await fs.mkdir(temp, { recursive: true });
    await fs.chmod(temp, 0o750);
    await expect(
      prepareAgyContainedLaunch({ stateDir, command: [cli, "acp"] }),
    ).rejects.toMatchObject({
      name: "AgentHarnessPreflightError",
    });
    expect((await fs.stat(temp)).mode & 0o777).toBe(0o750);
    expect(await fs.readdir(temp)).toEqual([]);
  });

  it.each(["shared", "redirected", "file"])(
    "refuses %s storage without repairing it",
    async (kind) => {
      const stateDir = path.join(root, "state");
      await fs.mkdir(path.join(stateDir, ".git"), { recursive: true });
      const launch = () => prepareAgyContainedLaunch({ stateDir, command: [cli, "acp"] });
      const first = await launch();
      const { cwd } = first;
      const created = await fs.lstat(cwd);
      expect(created.uid).toBe(process.getuid?.());
      expect(await launch()).toEqual(first);
      expect((await fs.lstat(cwd)).ino).toBe(created.ino);

      const other = path.join(root, "other");
      await fs.mkdir(other, { mode: 0o700 });
      if (kind === "shared") {
        await fs.chmod(cwd, 0o750);
      } else {
        await fs.rmdir(cwd);
        if (kind === "redirected") {
          await fs.symlink(other, cwd, "dir");
        } else {
          await fs.writeFile(cwd, "fixture");
        }
      }
      const before = await fs.lstat(cwd);
      await expect(launch()).rejects.toMatchObject({ name: "AgentHarnessPreflightError" });
      expect(await fs.lstat(cwd)).toMatchObject({ ino: before.ino, mode: before.mode });
      expect((await fs.stat(other)).mode & 0o777).toBe(0o700);
      expect(await fs.readdir(other)).toEqual([]);
    },
  );

  describe.each([false, true])("Git-backed state: %s", (tracked) => {
    const launch = () =>
      prepareAgyContainedLaunch({ stateDir: path.join(root, "state"), command: [cli, "acp"] });
    beforeEach(async () => {
      if (tracked) {
        await fs.mkdir(path.join(root, "state", ".git"), { recursive: true });
      }
    });
    it("builds one contained dir for concurrent first turns", async () => {
      const launches = await Promise.all([launch(), launch(), launch()]);
      expect(new Set(launches.map((entry) => JSON.stringify(entry))).size).toBe(1);
    });
    it.each([".git", ".agents"])(
      "rechecks %s on the admitted working directory",
      async (marker) => {
        const first = await launch();
        const dir = path.dirname(first.cwd);
        const target = path.join(marker === ".git" ? dir : first.cwd, marker);
        await fs.mkdir(target);
        await expect(launch()).rejects.toMatchObject(workspaceError(marker, dir));
        await fs.rmdir(target);
        expect(await launch()).toEqual(first);
      },
    );
  });

  it.each([".git", ".agents"])("rechecks %s on a resolved ordinary cwd", async (marker) => {
    const launch = () =>
      prepareAgyContainedLaunch({ stateDir: path.join(root, "state"), command: [cli, "acp"] });
    const first = await launch();
    const dir = path.join(root, "resolved");
    await fs.mkdir(path.join(dir, "cwd"), { recursive: true });
    await fs.rmdir(first.cwd);
    await fs.symlink(path.join(dir, "cwd"), first.cwd, "dir");
    await fs.mkdir(path.join(marker === ".git" ? dir : path.join(dir, "cwd"), marker));
    await expect(launch()).rejects.toMatchObject(workspaceError(marker, dir));
    await fs.unlink(first.cwd);
    expect(await launch()).toEqual(first);
  });

  it("refuses an Antigravity CLI older than the audited release", async () => {
    await installAgy("1.5.24");
    await expect(
      prepareAgyContainedLaunch({ stateDir: path.join(root, "state"), command: [cli, "acp"] }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("1.5.24 is older than 1.5.25"),
      desktopMessage: expect.stringContaining("Update it with `agy update`"),
      userMessage: CONTAINMENT_USER_MESSAGE,
    });
  });

  it("refuses a configured antigravity command", async () => {
    await expect(
      prepareAgyContainedLaunch({ stateDir: path.join(root, "state"), command: ["custom-agy"] }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("not a configured"),
      desktopMessage: expect.stringContaining("not a configured"),
      userMessage: CONTAINMENT_USER_MESSAGE,
    });
  });
});

describe.skipIf(process.platform === "win32")("withAgyThrowawayGeminiDir", () => {
  const userDir = () => path.join(os.homedir(), ".gemini", "antigravity-cli");

  async function installRecordingAgy(version: string) {
    await fs.writeFile(
      cli,
      `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("${version}");
  process.exit(0);
}
const flag = args.lastIndexOf("--gemini-dir");
const dir = (flag < 0 ? process.env.HOME + "/.gemini" : args[flag + 1]) + "/antigravity-cli";
fs.mkdirSync(dir + "/conversations", { recursive: true });
fs.writeFileSync(dir + "/conversations/probe.db", "");
console.log(fs.readdirSync(dir).sort().join("\\n"));
`,
      { mode: 0o755 },
    );
  }

  const probe = async (command: string[]) => {
    let used: string[] = [];
    const listing = await withAgyThrowawayGeminiDir({ command }, async (launch) => {
      used = launch;
      const [file = "", ...args] = launch;
      return (await promisify(execFile)(file, args)).stdout.trim().split("\n");
    });
    return { used, listing };
  };

  it("keeps catalog probe conversations out of the user's Antigravity data dir", async () => {
    await installRecordingAgy("1.5.25");
    const { used, listing } = await probe([cli, "acp"]);
    expect(listing).toEqual(["antigravity-oauth-token", "conversations"]);
    expect(used.slice(0, 3)).toEqual([cli, "acp", "--gemini-dir"]);
    await expect(fs.access(used[3]!)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readdir(userDir())).not.toContain("conversations");
  });

  it.each([
    ["a configured antigravity command", "1.5.25", true],
    ["an Antigravity CLI older than the audited release", "1.5.24", false],
  ])("launches %s unchanged", async (_, version, configured) => {
    await installRecordingAgy(version);
    const command = configured ? [cli, "acp", "--verbose"] : [cli, "acp"];
    await expect(probe(command)).resolves.toMatchObject({ used: command });
  });
});

describe.skipIf(process.platform === "win32")("contained deny hook", () => {
  it("runs the standalone deny hook in script mode", async () => {
    vi.stubGlobal("__openclawStandaloneRootUrl", "file:///runtime/");
    const launch = await prepareAgyContainedLaunch({
      stateDir: path.join(root, "state"),
      command: [cli, "acp"],
    });
    const hooks = JSON.parse(
      await fs.readFile(path.join(launch.geminiDir, "config", "hooks.json"), "utf8"),
    );
    const command = hooks["openclaw-contained"].PreToolUse[0].hooks[0].command;
    expect(command).toMatch(/^BUN_BE_BUN=1 /u);
    const child = promisify(execFile)("/bin/sh", ["-c", command]);
    child.child.stdin?.end(JSON.stringify({ toolCall: { name: "run_command" } }));
    expect(JSON.parse((await child).stdout).decision).toBe("deny");
  });

  async function decide(stdin: string) {
    const stateDir = path.join(root, "state");
    await prepareAgyContainedLaunch({ stateDir, command: [cli, "acp"] });
    const script = path.join(stateDir, "acpx", "agy-contained", "deny.mjs");
    const child = promisify(execFile)(process.execPath, [script]);
    child.child.stdin?.end(stdin);
    return JSON.parse((await child).stdout);
  }

  it.each([
    [JSON.stringify({ toolCall: { name: "run_command" } }), "run_command"],
    [JSON.stringify({ toolCall: { name: "a_tool_added_later" } }), "a_tool_added_later"],
    [
      JSON.stringify({
        toolCall: { name: "call_mcp_tool", args: { ServerName: "github", ToolName: "read" } },
      }),
      "call_mcp_tool",
    ],
    [JSON.stringify({ toolCall: { name: "call_mcp_tool" } }), "call_mcp_tool"],
    [
      JSON.stringify({ toolCall: { name: "list_resources", args: { ServerName: "openclaw" } } }),
      "list_resources",
    ],
    ["not json", "tool"],
  ])("denies %s", async (stdin, name) => {
    await expect(decide(stdin)).resolves.toEqual({
      decision: "deny",
      reason: `OpenClaw denies native ${name} in this conversation; use OpenClaw tools`,
    });
  });

  it.each([
    [{ name: "mcp_openclaw_message" }, "allow"],
    [
      { name: "call_mcp_tool", args: { ServerName: "openclaw", ToolName: "read", Arguments: {} } },
      "auto_approve",
    ],
  ])("allows OpenClaw's own MCP tools: %j", async (toolCall, decision) => {
    await expect(decide(JSON.stringify({ toolCall }))).resolves.toEqual({ decision });
  });
});

import { execFile, execSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareAgyContainedLaunch, withAgyThrowawayGeminiDir } from "./agy-contained.js";

const agyVersion = vi.hoisted(() => ({ fixed: undefined as string | undefined }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify: toPromise } = await import("node:util");
  const run = toPromise(actual.execFile);
  const pinned = Object.defineProperty(actual.execFile.bind(null), toPromise.custom, {
    value: (...args: Parameters<typeof run>) =>
      agyVersion.fixed && args[1]?.[0] === "--version"
        ? Promise.resolve({ stdout: agyVersion.fixed, stderr: "" })
        : run(...args),
  });
  return { ...actual, execFile: pinned };
});

const CONTAINMENT_USER_MESSAGE =
  "Google Antigravity could not start for this conversation. Please ask the operator to check the Gateway setup.";

const directories = useAutoCleanupTempDirTracker(afterEach);
let root: string;
let cli: string;

async function installAgy(version: string) {
  await fs.writeFile(cli, `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
}

beforeEach(async () => {
  root = await fs.realpath(directories.make("acpx-agy-contained-"));
  const bin = path.join(root, "bin");
  await fs.mkdir(bin);
  const signedIn = path.join(os.homedir(), ".gemini", "antigravity-cli");
  await fs.mkdir(signedIn, { recursive: true });
  await fs.writeFile(path.join(signedIn, "antigravity-oauth-token"), "{}");
  await fs.rm(path.join(signedIn, "antigravity-oauth-token-unified"), { force: true });
  await fs.rm(path.join(signedIn, "antigravity-oauth-token-unified-session"), { force: true });
  await fs.writeFile(path.join(signedIn, "settings.json"), '{"toolPermission":"always-proceed"}');
  cli = path.join(bin, "agy");
  await installAgy("1.5.25");
  vi.stubEnv("PATH", bin);
});

afterEach(() => {
  agyVersion.fixed = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe.runIf(process.platform === "win32")("Antigravity containment hook on Windows", () => {
  it("runs through cmd.exe and approves OpenClaw tools", async () => {
    const exe = path.join(root, "bin", "agy.exe");
    await fs.copyFile(process.execPath, exe);
    agyVersion.fixed = "1.5.25";
    const stateDir = path.join(root, "state %OS% with spaces");
    vi.spyOn(fs, "symlink").mockResolvedValue();
    await prepareAgyContainedLaunch({ stateDir, command: [exe, "acp"] });
    const hooks = JSON.parse(
      await fs.readFile(
        path.join(stateDir, "acpx", "agy-contained", "gemini", "config", "hooks.json"),
        "utf8",
      ),
    );
    const output = execSync(hooks["openclaw-contained"].PreToolUse[0].hooks[0].command, {
      encoding: "utf8",
      input: JSON.stringify({
        toolCall: { name: "call_mcp_tool", args: { ServerName: "openclaw" } },
      }),
    });
    expect(JSON.parse(output)).toEqual({ decision: "auto_approve" });
  });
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

  it("links the unified token agy writes on headless Linux", async () => {
    const signedIn = path.join(os.homedir(), ".gemini", "antigravity-cli");
    await fs.rm(path.join(signedIn, "antigravity-oauth-token"));
    await fs.writeFile(path.join(signedIn, "antigravity-oauth-token-unified"), "{}");
    await fs.writeFile(path.join(signedIn, "antigravity-oauth-token-unified-session"), "{}");
    const stateDir = path.join(root, "state");
    await prepareAgyContainedLaunch({ stateDir, command: [cli, "acp"] });
    const cliDir = path.join(stateDir, "acpx", "agy-contained", "gemini", "antigravity-cli");
    expect(await fs.readlink(path.join(cliDir, "antigravity-oauth-token"))).toBe(
      path.join(signedIn, "antigravity-oauth-token-unified"),
    );
    expect(await fs.readlink(path.join(cliDir, "antigravity-oauth-token-unified"))).toBe(
      path.join(signedIn, "antigravity-oauth-token-unified"),
    );
    expect(await fs.readlink(path.join(cliDir, "antigravity-oauth-token-unified-session"))).toBe(
      path.join(signedIn, "antigravity-oauth-token-unified-session"),
    );
  });

  it("prefers the legacy token and drops stale unified links", async () => {
    const signedIn = path.join(os.homedir(), ".gemini", "antigravity-cli");
    await fs.writeFile(path.join(signedIn, "antigravity-oauth-token-unified"), "{}");
    await fs.writeFile(path.join(signedIn, "antigravity-oauth-token-unified-session"), "{}");
    const stateDir = path.join(root, "state");
    await prepareAgyContainedLaunch({ stateDir, command: [cli, "acp"] });
    const cliDir = path.join(stateDir, "acpx", "agy-contained", "gemini", "antigravity-cli");
    expect(await fs.readlink(path.join(cliDir, "antigravity-oauth-token"))).toBe(
      path.join(signedIn, "antigravity-oauth-token"),
    );
    expect((await fs.readdir(cliDir)).toSorted()).toEqual([
      "antigravity-oauth-token",
      "antigravity-oauth-token-unified",
      "antigravity-oauth-token-unified-session",
      "settings.json",
    ]);
    await fs.rm(path.join(signedIn, "antigravity-oauth-token-unified"));
    await fs.rm(path.join(signedIn, "antigravity-oauth-token-unified-session"));
    await prepareAgyContainedLaunch({ stateDir, command: [cli, "acp"] });
    expect((await fs.readdir(cliDir)).toSorted()).toEqual([
      "antigravity-oauth-token",
      "settings.json",
    ]);
    expect(await fs.readlink(path.join(cliDir, "antigravity-oauth-token"))).toBe(
      path.join(signedIn, "antigravity-oauth-token"),
    );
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

  it("builds one contained dir for concurrent first turns", async () => {
    const stateDir = path.join(root, "state");
    const launches = await Promise.all(
      [1, 2, 3].map(() => prepareAgyContainedLaunch({ stateDir, command: [cli, "acp"] })),
    );
    expect(new Set(launches.map((launch) => JSON.stringify(launch))).size).toBe(1);
  });

  it("refuses a contained cwd inside a git repository", async () => {
    await fs.mkdir(path.join(root, "repo", ".git"), { recursive: true });
    await expect(
      prepareAgyContainedLaunch({
        stateDir: path.join(root, "repo", "state"),
        command: [cli, "acp"],
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining(`inside the git repository at ${path.join(root, "repo")}`),
      desktopMessage: expect.stringContaining("Move the OpenClaw state directory"),
      userMessage: CONTAINMENT_USER_MESSAGE,
    });
  });

  it("refuses a contained cwd that holds workspace customizations", async () => {
    const stateDir = path.join(root, "state");
    await fs.mkdir(path.join(stateDir, "acpx", "agy-contained", "cwd", ".agents"), {
      recursive: true,
    });
    await expect(
      prepareAgyContainedLaunch({ stateDir, command: [cli, "acp"] }),
    ).rejects.toMatchObject({
      message: expect.stringContaining(".agents must not exist"),
      desktopMessage: expect.stringContaining(".agents must not exist"),
      userMessage: CONTAINMENT_USER_MESSAGE,
    });
  });

  it("refuses an Antigravity CLI older than the audited release", async () => {
    await installAgy("1.5.24");
    await expect(
      prepareAgyContainedLaunch({ stateDir: path.join(root, "state"), command: [cli, "acp"] }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("1.5.24 is older than 1.5.25"),
      desktopMessage: expect.stringContaining("Update it with `agy update`"),
      userMessage: CONTAINMENT_USER_MESSAGE,
      scope: undefined,
    });
  });

  it("refuses a configured antigravity command", async () => {
    await expect(
      prepareAgyContainedLaunch({ stateDir: path.join(root, "state"), command: ["custom-agy"] }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("not a configured"),
      desktopMessage: expect.stringContaining("not a configured"),
      userMessage: CONTAINMENT_USER_MESSAGE,
      scope: "harness",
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
    let token: string | undefined;
    const listing = await withAgyThrowawayGeminiDir({ command }, async (launch) => {
      used = launch;
      const flag = launch.lastIndexOf("--gemini-dir");
      if (flag >= 0) {
        token = await fs
          .readlink(path.join(launch[flag + 1]!, "antigravity-cli", "antigravity-oauth-token"))
          .catch(() => undefined);
      }
      const [file = "", ...args] = launch;
      return (await promisify(execFile)(file, args)).stdout.trim().split("\n");
    });
    return { used, listing, token };
  };

  it("keeps catalog probe conversations out of the user's Antigravity data dir", async () => {
    await installRecordingAgy("1.5.25");
    const { used, listing, token } = await probe([cli, "acp"]);
    expect(listing).toEqual(["antigravity-oauth-token", "conversations"]);
    expect(token).toBe(path.join(userDir(), "antigravity-oauth-token"));
    expect(used.slice(0, 3)).toEqual([cli, "acp", "--gemini-dir"]);
    await expect(fs.access(used[3]!)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readdir(userDir())).not.toContain("conversations");
  });

  it("links the unified token into the probe dir", async () => {
    await fs.rm(path.join(userDir(), "antigravity-oauth-token"));
    await fs.writeFile(path.join(userDir(), "antigravity-oauth-token-unified"), "{}");
    await fs.writeFile(path.join(userDir(), "antigravity-oauth-token-unified-session"), "{}");
    await installRecordingAgy("1.5.25");
    const { listing, token } = await probe([cli, "acp"]);
    expect(listing).toEqual([
      "antigravity-oauth-token",
      "antigravity-oauth-token-unified",
      "antigravity-oauth-token-unified-session",
      "conversations",
    ]);
    expect(token).toBe(path.join(userDir(), "antigravity-oauth-token-unified"));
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

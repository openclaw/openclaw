import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareAgyContainedLaunch } from "./agy-contained.js";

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
  await fs.mkdir(path.join(os.homedir(), ".gemini", "antigravity-cli"), { recursive: true });
  cli = path.join(bin, "agy");
  await installAgy("1.5.25");
  vi.stubEnv("PATH", bin);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.skipIf(process.platform === "win32")("prepareAgyContainedLaunch", () => {
  it("builds the contained gemini dir idempotently and restores tampered files", async () => {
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
    const written = [await fs.readFile(hooks, "utf8"), await fs.readFile(deny, "utf8")];
    await fs.writeFile(hooks, "{}");
    await fs.writeFile(deny, "process.stdout.write('{}')");
    await expect(prepareAgyContainedLaunch({ stateDir, command: [cli, "acp"] })).resolves.toEqual(
      first,
    );
    expect([await fs.readFile(hooks, "utf8"), await fs.readFile(deny, "utf8")]).toEqual(written);
    expect(await fs.readlink(path.join(contained, "gemini", "antigravity-cli"))).toBe(
      path.join(os.homedir(), ".gemini", "antigravity-cli"),
    );
    expect(await fs.readdir(path.join(contained, "gemini", "config"))).toEqual(["hooks.json"]);
  });

  it("refuses a contained cwd inside a git repository", async () => {
    await fs.mkdir(path.join(root, "repo", ".git"), { recursive: true });
    await expect(
      prepareAgyContainedLaunch({
        stateDir: path.join(root, "repo", "state"),
        command: [cli, "acp"],
      }),
    ).rejects.toMatchObject({
      userMessage: expect.stringContaining(
        `inside the git repository at ${path.join(root, "repo")}`,
      ),
    });
  });

  it("refuses a contained cwd that holds workspace customizations", async () => {
    const stateDir = path.join(root, "state");
    await fs.mkdir(path.join(stateDir, "acpx", "agy-contained", "cwd", ".agents"), {
      recursive: true,
    });
    await expect(
      prepareAgyContainedLaunch({ stateDir, command: [cli, "acp"] }),
    ).rejects.toMatchObject({ userMessage: expect.stringContaining(".agents must not exist") });
  });

  it("refuses an Antigravity CLI older than the audited release", async () => {
    await installAgy("1.5.24");
    await expect(
      prepareAgyContainedLaunch({ stateDir: path.join(root, "state"), command: [cli, "acp"] }),
    ).rejects.toMatchObject({
      userMessage: expect.stringContaining("1.5.24 is older than 1.5.25"),
    });
  });

  it("refuses a configured antigravity command", async () => {
    await expect(
      prepareAgyContainedLaunch({ stateDir: path.join(root, "state"), command: ["custom-agy"] }),
    ).rejects.toMatchObject({ userMessage: expect.stringContaining("not a configured") });
  });
});

describe.skipIf(process.platform === "win32")("contained deny hook", () => {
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
    ["not json", "tool"],
  ])("denies %s", async (stdin, name) => {
    await expect(decide(stdin)).resolves.toEqual({
      decision: "deny",
      reason: `OpenClaw denies native ${name} in this conversation; use OpenClaw tools`,
    });
  });

  it("allows OpenClaw's own MCP tools", async () => {
    await expect(
      decide(JSON.stringify({ toolCall: { name: "mcp_openclaw_message" } })),
    ).resolves.toEqual({ decision: "allow" });
  });
});

import fs, { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  prepareAntigravityGeminiDir,
  removeAntigravitySessionGeminiDir,
  resolveAntigravitySessionGeminiDir,
  splitGeminiDirArg,
} from "./antigravity-gemini-dir.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function userGeminiDir(mcpConfig: string) {
  const root = mkdtempSync(path.join(tmpdir(), "agy-gemini-dir-"));
  roots.push(root);
  const source = path.join(root, "user");
  fs.mkdirSync(path.join(source, "antigravity-cli"), { recursive: true });
  fs.mkdirSync(path.join(source, "config", "plugins"), { recursive: true });
  fs.writeFileSync(path.join(source, "config", "config.json"), "{}");
  fs.writeFileSync(path.join(source, "config", "mcp_config.json"), mcpConfig);
  return { source, dir: path.join(root, "session") };
}

const server = {
  name: "openclaw-native-tools",
  url: "http://127.0.0.1:1234/mcp/route",
  headers: [{ name: "Authorization", value: "Bearer secret" }],
};

describe("prepareAntigravityGeminiDir", () => {
  it("lists the bridge with OpenClaw's tool budget beside the user's own servers and login", async () => {
    const { source, dir } = userGeminiDir(
      JSON.stringify({ mcpServers: { mine: { command: "my-server" } } }),
    );
    const command = await prepareAntigravityGeminiDir({
      command: ["agy", "acp", "--gemini-dir", source, "--disable-telemetry"],
      dir,
      server,
      timeoutSeconds: 630,
    });

    expect(command).toEqual(["agy", "acp", "--disable-telemetry", "--gemini-dir", dir]);
    const configFile = path.join(dir, "config", "mcp_config.json");
    expect(JSON.parse(fs.readFileSync(configFile, "utf8"))).toEqual({
      mcpServers: {
        mine: { command: "my-server" },
        "openclaw-native-tools": {
          serverUrl: server.url,
          headers: { Authorization: "Bearer secret" },
          timeoutSeconds: 630,
        },
      },
    });
    expect(fs.statSync(configFile).mode & 0o777).toBe(0o600);
    expect(fs.readlinkSync(path.join(dir, "antigravity-cli"))).toBe(
      path.join(source, "antigravity-cli"),
    );
    expect(fs.readlinkSync(path.join(dir, "config", "config.json"))).toBe(
      path.join(source, "config", "config.json"),
    );
    expect(fs.lstatSync(path.join(source, "config", "mcp_config.json")).isSymbolicLink()).toBe(
      false,
    );
  });

  it("drops the bridge when the session has none and keeps Antigravity's own files", async () => {
    const { source, dir } = userGeminiDir("");
    await prepareAntigravityGeminiDir({
      command: ["agy", "acp", `--gemini-dir=${source}`],
      dir,
      server,
      timeoutSeconds: 630,
    });
    fs.writeFileSync(path.join(dir, "created-by-agy"), "x");
    fs.mkdirSync(path.join(source, "new-entry"));

    await prepareAntigravityGeminiDir({
      command: ["agy", "acp", `--gemini-dir=${source}`],
      dir,
      timeoutSeconds: 630,
    });

    expect(
      JSON.parse(fs.readFileSync(path.join(dir, "config", "mcp_config.json"), "utf8")),
    ).toEqual({ mcpServers: {} });
    expect(fs.readFileSync(path.join(dir, "created-by-agy"), "utf8")).toBe("x");
    expect(fs.readlinkSync(path.join(dir, "new-entry"))).toBe(path.join(source, "new-entry"));
  });
});

describe("splitGeminiDirArg", () => {
  it("returns the command unchanged without a gemini dir", () => {
    expect(splitGeminiDirArg(["agy", "acp"])).toEqual({ command: ["agy", "acp"] });
  });
});

describe("removeAntigravitySessionGeminiDir", () => {
  it("deletes the session folder with its token but keeps the user's linked files", async () => {
    const { source } = userGeminiDir("{}");
    const homesDir = path.join(path.dirname(source), "homes");
    const dir = resolveAntigravitySessionGeminiDir(homesDir, "agent:main:harness:x:s1");
    await prepareAntigravityGeminiDir({
      command: ["agy", "acp", "--gemini-dir", source],
      dir,
      server,
      timeoutSeconds: 630,
    });
    expect(fs.existsSync(path.join(dir, "config", "mcp_config.json"))).toBe(true);

    await removeAntigravitySessionGeminiDir(homesDir, "agent:main:harness:x:s1");

    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(path.join(source, "antigravity-cli"))).toBe(true);
    expect(fs.readFileSync(path.join(source, "config", "config.json"), "utf8")).toBe("{}");
  });
});

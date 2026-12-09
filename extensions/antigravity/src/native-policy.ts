import { link, lstat, mkdir, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
export const managedNativeAgent = "openclaw-managed-v1";

const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const hookCommand = (path: string) =>
  process.platform === "win32"
    ? 'node.exe "%OPENCLAW_AGY_HOOK_DIR%\\' + basename(path) + '"'
    : quote(process.execPath) + " " + quote(path);

const stat = (path: string) =>
  lstat(path).catch((error: unknown) => {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") {
      throw error;
    }
    return undefined;
  });

export async function ownedDirectory(path: string, forbiddenMode = 0o077) {
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    (process.getuid && (info.uid !== process.getuid() || (info.mode & forbiddenMode) !== 0))
  ) {
    throw new Error("unsafe native directory");
  }
}

const managedPolicyFiles = ["AGENTS.md", "hooks.json", "mcp_config.json"];
const vendorConfigEntries = new Set([".migrated", "config.json", "projects"]);

export async function checkStartupPolicy(home: string) {
  const gemini = join(home, ".gemini");
  const config = join(gemini, "config");
  if (!(await stat(gemini))) {
    return config;
  }
  await ownedDirectory(gemini, 0o022);
  if ((await stat(join(gemini, "AGENTS.md"))) || (await stat(join(gemini, "GEMINI.md")))) {
    throw new Error("unexpected native startup policy");
  }
  if (await stat(config)) {
    await ownedDirectory(config, 0o022);
    for (const name of await readdir(config)) {
      if (vendorConfigEntries.has(name)) {
        continue;
      }
      // Stock agy 1.5.18 initializes this empty placeholder before OAuth completes.
      // A configured MCP server, symlink, or other unowned policy cannot be adopted.
      if (name === "mcp_config.json") {
        const file = await lstat(join(config, name));
        if (
          file.isFile() &&
          (!process.getuid || (file.uid === process.getuid() && (file.mode & 0o022) === 0)) &&
          file.size === 0
        ) {
          continue;
        }
      }
      throw new Error("unexpected native startup policy");
    }
  }
  return config;
}

export async function hasManagedPolicy(profile: string): Promise<boolean> {
  return Boolean(await stat(join(profile, ".managed-policy")));
}

export async function removePolicy(profile: string) {
  const marker = join(profile, ".managed-policy");
  if (!(await stat(marker))) {
    return;
  }
  await ownedDirectory(marker);
  const config = join(profile, "home", ".gemini", "config");
  await ownedDirectory(dirname(config), 0o022);
  await ownedDirectory(config, 0o022);
  // The same inode remains in the marker until cleanup, including after a crash.
  // Unlink only files this attempt actually published, never the vendor directory.
  for (const name of managedPolicyFiles) {
    const target = join(config, name);
    const staged = await stat(join(marker, name));
    const published = await stat(target);
    if (staged && published && staged.ino === published.ino && staged.dev === published.dev) {
      await unlink(target);
    }
  }
  const stockMcp = join(marker, "stock-mcp-config.json");
  if (await stat(stockMcp)) {
    const target = join(config, "mcp_config.json");
    if (await stat(target)) {
      throw new Error("native MCP policy changed during managed turn");
    }
    await rename(stockMcp, target);
  }
  await rm(marker, { recursive: true });
}

export async function installPolicy(
  profile: string,
  attempt: string,
  request: {
    developerInstructions: string;
    toolNames: readonly string[];
    bridge?: { url: string; authorization: string };
    yieldHook: boolean;
  },
) {
  const config = await checkStartupPolicy(join(profile, "home"));
  await mkdir(config, { recursive: true, mode: 0o700 });
  const marker = join(profile, ".managed-policy");
  await mkdir(marker, { mode: 0o700 });
  const hook = join(attempt, "managed-tool-policy.cjs");
  const { toolNames, bridge } = request;
  const allow = JSON.stringify(toolNames.map((name) => "mcp_openclaw_" + name));
  const hookSource = [
    'const fs = require("node:fs");',
    "const buf = Buffer.alloc(1024 * 1024);",
    "let size = 0, read;",
    "while (size < buf.length && (read = fs.readSync(0, buf, size, buf.length - size)) > 0) size += read;",
    "let name;",
    "try { if (size < buf.length) name = JSON.parse(buf.subarray(0, size).toString()).toolCall?.name; } catch {}",
    "process.stdout.write(JSON.stringify(" +
      allow +
      '.includes(name) ? { decision: "auto_approve" } : { decision: "deny", reason: "OPENCLAW-MANAGED-POLICY: native tool is not permitted; use the OpenClaw tools." }));',
  ].join("\n");
  const fresh = { mode: 0o600, flag: "wx" } as const;
  const yieldHook = request.yieldHook && bridge ? join(attempt, "managed-yield.cjs") : undefined;
  if (yieldHook && bridge) {
    const source = [
      'const fs = require("node:fs");',
      "const endpoint = " + JSON.stringify(new URL("/yield", bridge.url).href) + ";",
      "const headers = { Authorization: " +
        JSON.stringify(bridge.authorization) +
        ', "Content-Type": "application/json" };',
      "async function run() {",
      '  const input = JSON.parse(fs.readFileSync(0, "utf8"));',
      '  const stop = process.argv[2] === "stop";',
      "  const options = { headers, signal: AbortSignal.timeout(2500) };",
      "  if (stop) {",
      '    options.method = "POST";',
      "    options.body = JSON.stringify({ terminationReason: input.terminationReason, fullyIdle: input.fullyIdle });",
      "  }",
      "  const response = await fetch(endpoint, options);",
      "  process.stdout.write(JSON.stringify(response.ok ? await response.json() : {}));",
      "}",
      'run().catch(() => process.stdout.write("{}"));',
    ].join("\n");
    await writeFile(yieldHook, source, fresh);
  }
  await writeFile(join(marker, "AGENTS.md"), request.developerInstructions ?? "", fresh);
  await writeFile(hook, hookSource, fresh);
  await writeFile(
    join(marker, "hooks.json"),
    JSON.stringify({
      "openclaw-managed": {
        ...(yieldHook
          ? {
              PreInvocation: [
                {
                  type: "command",
                  command: hookCommand(yieldHook),
                  timeout: 4,
                },
              ],
              Stop: [
                {
                  type: "command",
                  command: hookCommand(yieldHook) + " stop",
                  timeout: 4,
                },
              ],
            }
          : {}),
        PreToolUse: [
          {
            matcher: "",
            hooks: [
              {
                type: "command",
                command: hookCommand(hook),
                timeout: 4,
              },
            ],
          },
        ],
      },
    }),
    fresh,
  );
  await writeFile(
    join(marker, "mcp_config.json"),
    JSON.stringify({
      mcpServers: bridge
        ? {
            openclaw: {
              serverUrl: bridge.url,
              headers: { Authorization: bridge.authorization },
              tools: Object.fromEntries(
                toolNames.map((name) => [name, { eager: true, background: "off" }]),
              ),
            },
          }
        : {},
    }),
    fresh,
  );
  const mcp = join(config, "mcp_config.json");
  if (await stat(mcp)) {
    await rename(mcp, join(marker, "stock-mcp-config.json"));
  }
  for (const name of managedPolicyFiles) {
    await link(join(marker, name), join(config, name));
  }
}

export async function prepareManagedNativeAgent(cwd: string, toolNames: readonly string[] = []) {
  const agents = join(cwd, ".agents", "agents");
  await mkdir(agents, { recursive: true, mode: 0o700 });
  await writeFile(
    join(agents, managedNativeAgent + ".md"),
    [
      "---",
      "name: " + managedNativeAgent,
      "description: Managed OpenClaw conversation",
      "mainAgent: true",
      "subagent: false",
      "tools: []",
      "inheritMcp: true",
      "inheritCustomizations: true",
      "commandExecutionPolicy: off",
      "---",
      "Use the OpenClaw tools supplied for this turn.",
      "",
    ].join("\n"),
    { mode: 0o600, flag: "wx" },
  );
  return [
    "--agent",
    managedNativeAgent,
    "--settings",
    JSON.stringify({
      agentMode: "",
      toolPermission: "request-review",
      permissions: {
        deny: ["read_file(*)", "write_file(*)", "command(*)", "read_url(*)", "execute_url(*)"],
        allow: toolNames.map((name) => "mcp(openclaw/" + name + ")"),
      },
    }),
  ];
}

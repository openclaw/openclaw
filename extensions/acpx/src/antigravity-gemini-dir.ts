import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

const GEMINI_DIR_FLAG = "--gemini-dir";
const CONFIG_DIR = "config";
const MCP_CONFIG_FILE = "mcp_config.json";

type AntigravityBridgeServer = {
  name: string;
  url: string;
  headers: ReadonlyArray<{ name: string; value: string }>;
};

export function splitGeminiDirArg(command: readonly string[]): {
  command: string[];
  sourceDir?: string;
} {
  const rest: string[] = [];
  let sourceDir: string | undefined;
  for (let i = 0; i < command.length; i += 1) {
    const arg = command[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === GEMINI_DIR_FLAG && i + 1 < command.length) {
      sourceDir = command[i + 1];
      i += 1;
    } else if (arg.startsWith(`${GEMINI_DIR_FLAG}=`)) {
      sourceDir = arg.slice(GEMINI_DIR_FLAG.length + 1);
    } else {
      rest.push(arg);
    }
  }
  return sourceDir ? { command: rest, sourceDir } : { command: rest };
}

export function resolveAntigravitySessionGeminiDir(homesDir: string, resourceKey: string): string {
  return path.join(homesDir, createHash("sha256").update(resourceKey).digest("hex").slice(0, 32));
}

export async function removeAntigravitySessionGeminiDir(
  homesDir: string,
  resourceKey: string,
): Promise<void> {
  await fs.rm(resolveAntigravitySessionGeminiDir(homesDir, resourceKey), {
    recursive: true,
    force: true,
  });
}

export async function prepareAntigravityGeminiDir(params: {
  command: readonly string[];
  dir: string;
  server?: AntigravityBridgeServer;
  timeoutSeconds: number;
}): Promise<string[]> {
  const split = splitGeminiDirArg(params.command);
  const sourceDir = path.resolve(split.sourceDir ?? path.join(os.homedir(), ".gemini"));
  const configDir = path.join(params.dir, CONFIG_DIR);
  await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
  await linkEntries(sourceDir, params.dir, CONFIG_DIR);
  await linkEntries(path.join(sourceDir, CONFIG_DIR), configDir, MCP_CONFIG_FILE);
  const userConfig = await readMcpConfig(path.join(sourceDir, CONFIG_DIR, MCP_CONFIG_FILE));
  const servers = isRecord(userConfig.mcpServers) ? { ...userConfig.mcpServers } : {};
  if (params.server) {
    servers[params.server.name] = {
      serverUrl: params.server.url,
      headers: Object.fromEntries(params.server.headers.map((h) => [h.name, h.value])),
      timeoutSeconds: params.timeoutSeconds,
    };
  }
  const content = `${JSON.stringify({ ...userConfig, mcpServers: servers }, null, 2)}\n`;
  const target = path.join(configDir, MCP_CONFIG_FILE);
  if ((await fs.readFile(target, "utf8").catch(() => undefined)) !== content) {
    const tmp = `${target}.${process.pid}.tmp`;
    await fs.writeFile(tmp, content, { mode: 0o600 });
    await fs.rename(tmp, target);
  }
  return [...split.command, GEMINI_DIR_FLAG, params.dir];
}

async function linkEntries(sourceDir: string, dir: string, skip: string): Promise<void> {
  const names = await fs.readdir(sourceDir).catch((): string[] => []);
  for (const name of names) {
    if (name === skip) {
      continue;
    }
    const source = path.join(sourceDir, name);
    const link = path.join(dir, name);
    const existing = await fs.lstat(link).catch(() => undefined);
    if (existing && !existing.isSymbolicLink()) {
      continue;
    }
    if (existing && (await fs.readlink(link)) === source) {
      continue;
    }
    await fs.rm(link, { force: true });
    await fs.symlink(source, link);
  }
}

async function readMcpConfig(file: string): Promise<Record<string, unknown>> {
  const raw = (await fs.readFile(file, "utf8").catch(() => "")).trim();
  if (!raw) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

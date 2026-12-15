import { lookup } from "node:dns/promises";
import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { userInfo } from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { isLoopbackHost } from "openclaw/plugin-sdk/request-url";
import { findManagedLlamaServerAsset } from "./src/llama-server-assets.js";
import {
  MANAGED_LLAMA_CPP_CONFIG_REQUIRED_MESSAGE,
  resolveManagedLlamaCppProviderConfig,
} from "./src/managed-provider-config.js";

export function inspectEmbeddingProviderSetup(params: {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  agentId: string;
  provider: string;
}): {
  provider: string;
  reason: string;
  requirement: string;
  fixHint: string;
} | null {
  if (params.provider !== "local") {
    return null;
  }
  const fixHint =
    `Run \`openclaw models --agent ${params.agentId} auth login --provider llama-cpp --method local\` ` +
    "in an interactive terminal, then rerun this check.";
  try {
    resolveManagedLlamaCppProviderConfig(params.config);
  } catch {
    return {
      provider: params.provider,
      reason: MANAGED_LLAMA_CPP_CONFIG_REQUIRED_MESSAGE,
      requirement: "managed-llama-cpp-setup",
      fixHint,
    };
  }
  return null;
}

type LaunchContext = {
  command: string;
  args: string[];
  cwd?: string;
  baseUrl?: string;
  healthUrl?: string;
  resolveHost?: (hostname: string) => Promise<readonly { address: string }[]>;
  configuredBaseUrls?: readonly string[];
  getEnv: (name: string) => string | undefined;
};

function accountConfigDir(home: string | undefined) {
  try {
    return path.join(home || userInfo().homedir, ".config");
  } catch {
    return undefined;
  }
}

// b12774 common_params_apply_system_config applies [*] then the default
// preset in each file, before the environment and command line.
function nativePolicy({ getEnv, cwd }: LaunchContext) {
  const roots =
    process.platform === "win32"
      ? [getEnv("PROGRAMDATA"), getEnv("APPDATA")]
      : ["/etc", getEnv("XDG_CONFIG_HOME") || accountConfigDir(getEnv("HOME"))];
  let host: string | undefined;
  let port: string | undefined;
  for (const root of roots) {
    if (!root) {
      continue;
    }
    const file = path.resolve(cwd ?? process.cwd(), root, "llama.cpp", "config.ini");
    if (!existsSync(file)) {
      continue;
    }
    let section = "default";
    type Policy = {
      port?: string;
      envPort?: string;
      envHost?: string;
      host?: string;
      explicit?: boolean;
    };
    const sections: Record<"default" | "*", Policy> = { default: {}, "*": {} };
    for (const raw of readFileSync(file, "utf8").split(/[\r\n]/u)) {
      const line = raw.split(/[;#]/u, 1)[0]?.trim() ?? "";
      if (line.startsWith("[")) {
        section = line.slice(1, -1).trim();
        if (section === "default" || section === "*") {
          sections[section] = {};
        }
        continue;
      }
      if (section !== "*" && section !== "default") {
        continue;
      }
      const index = line.indexOf("=");
      if (index < 0) {
        continue;
      }
      const key = line.slice(0, index).trim();
      if (key === "cors-origins" || key === "LLAMA_ARG_CORS_ORIGINS") {
        sections[section].explicit = true;
      } else if (key === "port" || key === "LLAMA_ARG_PORT") {
        sections[section][key === "port" ? "port" : "envPort"] = line.slice(index + 1).trim();
      } else if (key === "host" || key === "LLAMA_ARG_HOST") {
        // b12774 iterates sorted keys, so host wins over LLAMA_ARG_HOST in either file order.
        sections[section][key === "host" ? "host" : "envHost"] = line.slice(index + 1).trim();
      }
    }
    if (sections.default.explicit || sections["*"].explicit) {
      return { explicit: true };
    }
    port =
      sections.default.port ??
      sections.default.envPort ??
      sections["*"].port ??
      sections["*"].envPort ??
      port;
    host =
      sections.default.host ??
      sections.default.envHost ??
      sections["*"].host ??
      sections["*"].envHost ??
      host;
  }
  return { explicit: false, host, port };
}

// Match b12774 parse_csv_row and the host handler's empty-field filtering.
function listeners(value: string) {
  const result: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '"' && (quoted || !field)) {
      if (quoted && value[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (ch === "," && !quoted) {
      result.push(field.trim());
      field = "";
    } else {
      field += ch;
    }
  }
  result.push(field.trim());
  return result.filter(Boolean);
}

function canonicalAddress(value: string) {
  return isIP(value) === 6 ? (URL.parse("http://[" + value + "]/")?.hostname ?? value) : value;
}

// b12774 checks Host against the authority of each entry, but compares
// Origin against the entire entry. A non-web scheme admits a native Host
// without granting either HTTP or HTTPS cross-origin access. Recheck on pin changes.
async function nativeAliasPolicy(ctx: LaunchContext, hosts: string[], port: number) {
  const entries = new Set<string>();
  const listenerAddresses = new Set(hosts.map(canonicalAddress));
  const resolve = ctx.resolveHost ?? ((name: string) => lookup(name, { all: true }));
  for (const raw of new Set([...(ctx.configuredBaseUrls ?? []), ctx.baseUrl, ctx.healthUrl])) {
    // An explicitly configured loopback proxy may forward its original Host.
    // Do not infer that permission from a synthesized health URL.
    const healthProxy = raw === ctx.healthUrl;
    const url = raw ? URL.parse(raw) : null;
    if (
      !url ||
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hostname === "localhost" ||
      isIP(url.hostname) ||
      !/^[a-z0-9._-]+$/iu.test(url.hostname)
    ) {
      continue;
    }
    const addresses = await resolve(url.hostname).catch(() => []);
    if (
      addresses.length &&
      addresses.every(({ address }) => isLoopbackHost(address)) &&
      (healthProxy ||
        Number(url.port || (url.protocol === "https:" ? 443 : 80)) !== port ||
        addresses.some(
          ({ address }) =>
            listenerAddresses.has(canonicalAddress(address)) || listenerAddresses.has("localhost"),
        ))
    ) {
      entries.add("openclaw-native://" + url.host);
    }
  }
  return [...entries].join(",") || "localhost";
}

export async function resolveLocalServiceArgs(ctx: LaunchContext): Promise<string[]> {
  const { command, args, getEnv } = ctx;
  if (
    !findManagedLlamaServerAsset(command) ||
    getEnv("LLAMA_ARG_CORS_ORIGINS") !== undefined ||
    args.some((arg) => /^--cors[-_]origins(?:=|$)/u.test(arg))
  ) {
    return args;
  }
  const native = nativePolicy(ctx);
  if (native.explicit) {
    return args;
  }
  let port = getEnv("LLAMA_ARG_PORT") ?? native.port ?? "8080";
  let host = getEnv("LLAMA_ARG_HOST") ?? native.host ?? "127.0.0.1";
  for (const [i, arg] of args.entries()) {
    if (arg === "--port") {
      port = args[i + 1] ?? "";
    } else if (arg.startsWith("--port=")) {
      port = arg.slice(7);
    }
    if (arg === "--host") {
      host = args[i + 1] ?? "";
    } else if (arg.startsWith("--host=")) {
      host = arg.slice(7);
    }
  }
  const hosts = listeners(host);
  if (!hosts.length || !hosts.every((listener) => isLoopbackHost(listener))) {
    return args;
  }
  return [...args, "--cors-origins", await nativeAliasPolicy(ctx, hosts, Number(port))];
}

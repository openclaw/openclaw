import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { parseTcpPort } from "openclaw/plugin-sdk/number-runtime";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID, LLAMA_CPP_EMBEDDING_MEDIA_ID } from "./defaults.js";
import { nativeLlamaConfigPaths } from "./direct-io-default.js";
import {
  assertMediaSource,
  assertMediaSourceSettings,
  readModelSections,
  readNativeListener,
  mediaSourceError,
} from "./llama-server-preset.js";

export function embeddingPresetDigest(contents: string, native = false) {
  const { header, sections } = readModelSections(contents);
  const scopes = native
    ? [header, sections.get("default"), sections.get("*")]
    : [
        header,
        sections.get("*"),
        sections.get(DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID),
        sections.get(LLAMA_CPP_EMBEDDING_MEDIA_ID),
      ];
  const settings = scopes.map((scope) =>
    (scope ?? "")
      .split(/\r\n?|\n/u)
      .map((line) => line.split(/[;#]/u, 1)[0]?.trim())
      .filter(Boolean),
  );
  return createHash("sha256").update(JSON.stringify(settings)).digest("hex");
}

async function readConfig(config: string) {
  return await fs.readFile(config, "utf8").catch((error: unknown) => {
    if (asOptionalRecord(error)?.code !== "ENOENT") {
      throw Object.assign(
        new Error(
          "Cannot verify managed media sources. Check read access to llama.cpp config.ini and the models preset, then retry.",
        ),
        { code: "UNSUPPORTED_EMBEDDING_MEDIA" },
      );
    }
  });
}

type ManagedService = NonNullable<ModelProviderConfig["localService"]>;

export function embeddingServiceEnv(service: ManagedService) {
  const env: NodeJS.ProcessEnv = Object.create(null);
  for (const source of [process.env, service.env ?? {}]) {
    const keys = Object.keys(source);
    for (const key of process.platform === "win32" ? keys.toSorted().toReversed() : keys) {
      env[process.platform === "win32" ? key.toUpperCase() : key] = source[key];
    }
  }
  return env;
}

function restartAddress(entry: string) {
  const host = entry.trim().toLowerCase();
  if (host === "0.0.0.0") {
    return "127.0.0.1";
  }
  if (host === "localhost" || (net.isIPv4(host) && host.startsWith("127."))) {
    return host;
  }
  const literal = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (net.isIPv6(literal) && !literal.includes("%")) {
    const normalized = new URL(`http://[${literal}]`).hostname;
    if (normalized === "[::]" || normalized === "[::1]") {
      return "::1";
    }
  }
  throw Object.assign(
    new Error(
      "Cannot verify the llama.cpp backend listener for local media embeddings. Set --host 127.0.0.1 on the managed router and restart it before enabling media.",
    ),
    { code: "UNSUPPORTED_EMBEDDING_MEDIA" },
  );
}

export async function resolveEmbeddingLaunch(service: ManagedService) {
  const env = embeddingServiceEnv(service);
  const listener: { host?: string; port?: string } = {};
  const args = service.args ?? [];
  const settings = createHash("sha256").update(JSON.stringify(args));
  for (const key of Object.keys(env).toSorted()) {
    const value = env[key];
    if (key.startsWith("LLAMA_ARG_") && value !== undefined) {
      assertMediaSource(key, value, "the environment or localService.env");
      settings.update(JSON.stringify([key, value]));
    }
  }
  for (const config of nativeLlamaConfigPaths(env, service.cwd)) {
    const contents = await readConfig(config);
    if (contents) {
      assertMediaSourceSettings(contents, true);
      settings.update(JSON.stringify([config, embeddingPresetDigest(contents, true)]));
      Object.assign(listener, readNativeListener(contents));
    }
  }
  const lastOption = (name: string) => {
    const index = args.findLastIndex((arg) => arg === name || arg.startsWith(name + "="));
    return index < 0
      ? undefined
      : args[index] === name
        ? args[index + 1]
        : args[index]?.slice(name.length + 1);
  };
  const host = lastOption("--host") ?? env.LLAMA_ARG_HOST ?? listener.host ?? "127.0.0.1";
  const port = lastOption("--port") ?? env.LLAMA_ARG_PORT ?? listener.port ?? "9931";
  if (parseTcpPort(port) === null) {
    throw Object.assign(
      new Error(
        "Local media embeddings require a fixed llama.cpp backend port. Set --port to a TCP port from 1 to 65535 and restart the router.",
      ),
      { code: "UNSUPPORTED_EMBEDDING_MEDIA" },
    );
  }
  return {
    launchSettings: settings.digest("hex"),
    listener: { hostname: host.split(",").map(restartAddress).join(","), port },
  };
}

export async function assertManagedMediaSettings(
  service: ManagedService,
  preset: string,
  cacheDir: string,
) {
  if (/[;#\r\n]/u.test(cacheDir)) {
    throw Object.assign(
      new Error(
        "Local media embeddings require a verified model and projector. Choose a modelCacheDir without INI comments (; or #) or line breaks, update the preset and restart the router.",
      ),
      { code: "UNSUPPORTED_EMBEDDING_MEDIA" },
    );
  }
  const args = service.args ?? [];
  const devices = new Map<string, string | undefined>();
  for (const [index, arg] of args.entries()) {
    if (!arg.startsWith("-")) {
      continue;
    }
    const [option = "", inline] = arg.split("=", 2);
    const key = option.replace(/^--?/u, "").replaceAll("_", "-");
    const value = inline ?? args[index + 1];
    if (key === "device" || key === "dev") {
      devices.set("device", value);
    } else if (key === "mmproj-device" || key === "mmdev") {
      devices.set("mmproj-device", value);
    } else if (key === "models-preset" && value !== preset) {
      throw mediaSourceError("models-preset", "localService.args");
    } else {
      assertMediaSource(key, inline ?? "true", "localService.args");
    }
  }
  for (const [key, value] of devices) {
    if (value !== "none") {
      throw Object.assign(
        new Error(
          `Router-wide --${key} overrides CPU placement for local media embeddings. Remove it from models.providers.llama-cpp.localService.args, set ${key} in the desired model's preset section instead, and restart the router.`,
        ),
        { code: "UNSUPPORTED_EMBEDDING_MEDIA" },
      );
    }
  }
  const launch = await resolveEmbeddingLaunch(service);
  const contents = await readConfig(path.resolve(service.cwd ?? "", preset));
  if (contents) {
    assertMediaSourceSettings(contents, false);
  }
  return { ...launch, presetSha256: contents ? embeddingPresetDigest(contents) : undefined };
}

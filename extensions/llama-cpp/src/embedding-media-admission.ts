import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { nativeLlamaConfigPaths } from "./direct-io-default.js";
import {
  assertMediaSource,
  assertMediaSourceSettings,
  mediaSourceError,
} from "./llama-server-preset.js";

export async function assertManagedMediaSettings(
  service: NonNullable<ModelProviderConfig["localService"]>,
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
  const env: NodeJS.ProcessEnv = Object.create(null);
  for (const source of [process.env, service.env ?? {}]) {
    const keys = Object.keys(source);
    for (const key of process.platform === "win32" ? keys.toSorted().toReversed() : keys) {
      env[process.platform === "win32" ? key.toUpperCase() : key] = source[key];
    }
  }
  const settings = createHash("sha256").update(JSON.stringify(args));
  for (const key of Object.keys(env).toSorted()) {
    const value = env[key];
    if (key.startsWith("LLAMA_ARG_") && value !== undefined) {
      assertMediaSource(key, value, "the environment or localService.env");
      settings.update(JSON.stringify([key, value]));
    }
  }
  async function checkFile(config: string, native: boolean) {
    const contents = await fs.readFile(config, "utf8").catch((error: unknown) => {
      if (asOptionalRecord(error)?.code !== "ENOENT") {
        throw Object.assign(
          new Error(
            "Cannot verify managed media sources. Check read access to llama.cpp config.ini and the models preset, then retry.",
          ),
          { code: "UNSUPPORTED_EMBEDDING_MEDIA" },
        );
      }
    });
    if (contents) {
      assertMediaSourceSettings(contents, native);
      if (native) {
        settings.update(JSON.stringify([config, contents]));
      }
    }
  }
  for (const config of nativeLlamaConfigPaths(env, service.cwd)) {
    await checkFile(config, true);
  }
  await checkFile(path.resolve(service.cwd ?? "", preset), false);
  return settings.digest("hex");
}

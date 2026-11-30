import { createPrivateKey } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionEntry } from "../../../config/sessions/types.js";

/** Pilot refresh grants packed their host-bound device key after the last tilde. */
export function unpackGeminiRefresh(profile: Record<string, unknown>): boolean {
  if (profile.type !== "oauth" || typeof profile.refresh !== "string") {
    return true;
  }
  const separator = profile.refresh.lastIndexOf("~");
  if (separator < 0) {
    return true;
  }
  try {
    const packed: unknown = JSON.parse(
      Buffer.from(profile.refresh.slice(separator + 1), "base64url").toString("utf8"),
    );
    if (!isRecord(packed) || !isRecord(packed.key)) {
      return false;
    }
    const { kty, crv, x, y, d } = packed.key;
    if (
      kty !== "EC" ||
      crv !== "P-256" ||
      typeof x !== "string" ||
      typeof y !== "string" ||
      typeof d !== "string" ||
      (packed.nonce !== undefined && typeof packed.nonce !== "string")
    ) {
      return false;
    }
    const jwk = { kty, crv, x, y, d };
    createPrivateKey({ key: jwk, format: "jwk" });
    profile.dpop = { jwk, ...(packed.nonce ? { nonce: packed.nonce } : {}) };
    profile.refresh = profile.refresh.slice(0, separator);
    return true;
  } catch {
    return false;
  }
}

export function migrateGeminiModelRef(ref: string): string | null {
  const next = ref.replace(/^gemini\//, "google/").replace(/@gemini:([^@]+)$/, "@google:$1");
  return next === ref ? null : next;
}

/** Remove registration only; never remove a plugin checkout from disk. */
export function removeGeminiPlugin(raw: Record<string, unknown>): boolean {
  if (!isRecord(raw.plugins)) {
    return false;
  }
  const plugins = raw.plugins;
  let changed = false;
  if (isRecord(plugins.entries) && Object.hasOwn(plugins.entries, "gemini")) {
    delete plugins.entries.gemini;
    changed = true;
  }
  for (const key of ["allow", "deny"]) {
    const list = plugins[key];
    if (Array.isArray(list)) {
      const next = list.filter((id) => id !== "gemini");
      if (next.length !== list.length) {
        plugins[key] = next;
        changed = true;
      }
    }
  }
  if (isRecord(plugins.load) && Array.isArray(plugins.load.paths)) {
    const next = plugins.load.paths.filter((entry: unknown) => {
      if (typeof entry !== "string" || entry === "") {
        return true;
      }
      try {
        const manifest: unknown = JSON.parse(
          fs.readFileSync(path.join(entry, "openclaw.plugin.json"), "utf8"),
        );
        return !isRecord(manifest) || manifest.id !== "gemini";
      } catch {
        return true;
      }
    });
    if (next.length !== plugins.load.paths.length) {
      plugins.load.paths = next;
      changed = true;
    }
  }
  return changed;
}
function rewriteGeminiSessionRoutes(entry: SessionEntry): boolean {
  let changed = false;
  const rewrite = <P extends string, M extends string>(
    owner: Partial<Record<P | M, string>>,
    providerKey: P,
    modelKey: M,
  ) => {
    const provider = owner[providerKey];
    const model = owner[modelKey];
    const replacement = model ? migrateGeminiModelRef(model) : null;
    if (provider !== "gemini" && (provider || !replacement)) {
      return;
    }
    owner[providerKey] = "google";
    if (model) {
      owner[modelKey] = (replacement ?? model).replace(/^google\//, "");
    }
    changed = true;
  };
  rewrite(entry, "modelProvider", "model");
  rewrite(entry, "providerOverride", "modelOverride");
  rewrite(entry, "modelOverrideFallbackOriginProvider", "modelOverrideFallbackOriginModel");
  if (entry.modelFallback) {
    rewrite(entry.modelFallback, "prevProvider", "prevModel");
    rewrite(entry.modelFallback, "prevProviderOverride", "prevModelOverride");
    rewrite(
      entry.modelFallback,
      "prevModelOverrideFallbackOriginProvider",
      "prevModelOverrideFallbackOriginModel",
    );
  }
  return changed;
}

export { rewriteGeminiSessionRoutes };

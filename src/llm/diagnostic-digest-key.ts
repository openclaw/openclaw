// Per-install keyed digest for bounded diagnostic content.
//
// A content-derived digest confirms guessed content when it is published: an
// observer holding the digest can test candidate buffers and learn which one was
// rejected. Keying the digest with a per-install secret removes that oracle,
// while keeping the digest stable for the lifetime of the install so an
// operator can still tell a repeated rejection from a new one.
//
// The secret lives in the state directory beside the other install-scoped
// material, is created once with 0600, and is never logged or exported.
//
// The digest never degrades to a content-derived value. When the install secret
// cannot be stored the digest falls back to a process-local secret, and when no
// key material can be produced at all it degrades to a content-independent
// marker. Both fallbacks keep the published value from confirming guessed
// content, which is the property this digest exists to provide.

import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../config/state-dir.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

const DIAGNOSTIC_DIGEST_KEY_FILENAME = "diagnostic-digest.key";
const DIAGNOSTIC_DIGEST_KEY_BYTES = 32;
const DIAGNOSTIC_DIGEST_HEX_CHARS = 12;

// The published value carries the scope that produced it, so a reader of a
// single diagnostic can tell an install-stable digest from a process-scoped
// one. Both forms stay inside the base-36 shape consumers gate on.
const INSTALL_SCOPE_PREFIX = "k";
const PROCESS_SCOPE_PREFIX = "p";
// Content-independent marker for the case where no key material exists at all.
const UNAVAILABLE_MARKER = "unavailable";

type DiagnosticDigestContext = {
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
};

type DiagnosticDigestKeyMaterial = {
  scope: "install" | "process";
  key: Buffer;
};

// Install-scoped material is cached per state directory, matching how the
// config-journal fingerprint key is cached.
const installKeyCache = new Map<string, DiagnosticDigestKeyMaterial>();
let processKeyMaterial: DiagnosticDigestKeyMaterial | undefined;
let warnedProcessScope = false;

/** Loads the install-scoped digest secret, creating it on first use. */
function loadInstallScopedKey(stateDir: string): DiagnosticDigestKeyMaterial | undefined {
  const cached = installKeyCache.get(stateDir);
  if (cached) {
    return cached;
  }
  const keyPath = path.join(stateDir, DIAGNOSTIC_DIGEST_KEY_FILENAME);
  try {
    let key: Buffer;
    try {
      key = readFileSync(keyPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const created = randomBytes(DIAGNOSTIC_DIGEST_KEY_BYTES);
      try {
        // Exclusive create so a concurrent writer never observes a partial key.
        writeFileSync(keyPath, created, { flag: "wx", mode: 0o600 });
        key = created;
      } catch (createError) {
        if ((createError as NodeJS.ErrnoException).code !== "EEXIST") {
          throw createError;
        }
        key = readFileSync(keyPath);
      }
    }
    if (key.length !== DIAGNOSTIC_DIGEST_KEY_BYTES) {
      throw new Error("Invalid diagnostic digest key");
    }
    chmodSync(keyPath, 0o600);
    const material: DiagnosticDigestKeyMaterial = { scope: "install", key };
    installKeyCache.set(stateDir, material);
    return material;
  } catch {
    return undefined;
  }
}

/**
 * Loads a process-local secret. Used when the install-scoped secret cannot be
 * stored: the digest stays keyed, so it still cannot confirm guessed content,
 * but it is only stable for the lifetime of this process.
 */
function loadProcessScopedKey(): DiagnosticDigestKeyMaterial | undefined {
  if (processKeyMaterial) {
    return processKeyMaterial;
  }
  try {
    const key = randomBytes(DIAGNOSTIC_DIGEST_KEY_BYTES);
    processKeyMaterial = { scope: "process", key };
    return processKeyMaterial;
  } catch {
    return undefined;
  }
}

function resolveDiagnosticDigestKey(
  context?: DiagnosticDigestContext,
): DiagnosticDigestKeyMaterial | undefined {
  let stateDir: string;
  try {
    stateDir = resolveStateDir(context?.env, context?.homedir);
  } catch {
    stateDir = "";
  }
  if (stateDir) {
    const installScoped = loadInstallScopedKey(stateDir);
    if (installScoped) {
      return installScoped;
    }
  }
  const processScoped = loadProcessScopedKey();
  if (processScoped && !warnedProcessScope) {
    warnedProcessScope = true;
    createSubsystemLogger("transport").warn(
      "diagnostic digest key unavailable; using a process-local key so digests stay keyed but are not stable across restarts",
      { stateDir: stateDir || undefined },
    );
  }
  return processScoped;
}

/**
 * Derives a keyed digest for bounded diagnostic content.
 *
 * The result always exists and is never derived from the content alone: an
 * install-scoped secret is used when available, a process-local secret when it
 * is not, and a content-independent marker when no key material exists. A
 * caller can therefore treat the returned digest as safe to publish.
 */
export function hashDiagnosticValue(value: string, context?: DiagnosticDigestContext): string {
  const material = resolveDiagnosticDigestKey(context);
  if (!material) {
    return UNAVAILABLE_MARKER;
  }
  const prefix = material.scope === "install" ? INSTALL_SCOPE_PREFIX : PROCESS_SCOPE_PREFIX;
  return `${prefix}${createHmac("sha256", material.key)
    .update(value)
    .digest("hex")
    .slice(0, DIAGNOSTIC_DIGEST_HEX_CHARS)}`;
}

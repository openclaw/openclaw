import { spawnSync } from "node:child_process";
import os from "node:os";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";

type OsSummary = {
  platform: NodeJS.Platform;
  arch: string;
  release: string;
  label: string;
};

type OsFacts = Omit<OsSummary, "label"> & {
  productVersion?: string;
  runtimeLabel?: string;
  summary?: OsSummary;
};
let cachedOsFacts: OsFacts | undefined;

function resolveOsFacts(): OsFacts {
  return (cachedOsFacts ??= {
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
  });
}

export const DARWIN_SYSTEM_PROBE_TIMEOUT_MS = 5_000;

function readDarwinProductVersion(facts: OsFacts): string {
  if (facts.productVersion !== undefined) {
    return facts.productVersion;
  }
  const res = spawnSync("sw_vers", ["-productVersion"], {
    encoding: "utf-8",
    timeout: resolveTimeoutMs("infra.darwin-system-probe", DARWIN_SYSTEM_PROBE_TIMEOUT_MS),
    killSignal: "SIGKILL",
  });
  const out = normalizeOptionalString(res.stdout) ?? "";
  if (out) {
    facts.productVersion = out;
  }
  return out || os.release();
}

export function resolveDarwinProductVersion(): string {
  return readDarwinProductVersion(resolveOsFacts());
}

export function resolveRuntimeOsLabel(): string {
  const facts = resolveOsFacts();
  return (facts.runtimeLabel ??=
    facts.platform === "darwin"
      ? `macOS ${readDarwinProductVersion(facts)}`
      : `${os.type()} ${facts.release}`);
}

export function resolveOsSummary(): OsSummary {
  const facts = resolveOsFacts();
  if (!facts.summary) {
    const { platform, arch, release } = facts;
    const label =
      platform === "darwin"
        ? `macos ${readDarwinProductVersion(facts)}`
        : `${platform === "win32" ? "windows" : platform} ${release}`;
    facts.summary = { platform, arch, release, label: `${label} (${arch})` };
  }
  return facts.summary;
}

import fs from "node:fs/promises";
import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { hasErrnoCode } from "../infra/errno.js";
import { resolveGatewaySystemdServiceName, isNodeLaunchAgentLabel } from "./constants.js";
import { detectSystemdServiceMarker, hasGatewayServiceMarker } from "./inspect-markers.js";
import { parseSystemdServiceDirectives } from "./systemd-unit.js";

export type ExtraGatewayService = {
  platform: "darwin" | "linux" | "win32";
  label: string;
  detail: string;
  sourcePath?: string;
  scope: "user" | "system";
  marker?: "openclaw" | "clawdbot";
  legacy?: boolean;
  windowsStartupEntry?: string;
};

type ScannedGatewayService = ExtraGatewayService & { extra: boolean; managedGateway: boolean };

export function isPotentialGatewayServiceName(
  name: string,
  platform: "darwin" | "linux",
  selected?: string,
): boolean {
  return (
    name === selected ||
    (platform === "darwin"
      ? (name.startsWith("ai.openclaw.") && !isNodeLaunchAgentLabel(name)) ||
        /clawdbot.*gateway/.test(name)
      : /^(?:openclaw|clawdbot)(?:$|@|-gateway(?:$|[-.@]))/.test(name))
  );
}

type ServiceFileEntry = {
  entry: string;
  name: string;
  fullPath: string;
  contents: Buffer;
};

export type ServiceFileInspectionError = { source: string; message: string };

export async function collectServiceFiles(params: {
  dir: string;
  checkDeadline?: () => void;
  extension: string;
  includeEntry?: (entry: string) => boolean;
  isPotentialName: (name: string) => boolean;
  errors?: ServiceFileInspectionError[];
}): Promise<ServiceFileEntry[]> {
  const out: ServiceFileEntry[] = [];
  let entries: string[];
  params.checkDeadline?.();
  try {
    entries = await fs.readdir(params.dir);
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      params.errors?.push({ source: params.dir, message: "Service path could not be inspected." });
    }
    return out;
  }
  for (const entry of entries.toSorted()) {
    if (!entry.endsWith(params.extension) || (params.includeEntry && !params.includeEntry(entry))) {
      continue;
    }
    const name = entry.slice(0, -params.extension.length);
    const fullPath = path.join(params.dir, entry);
    let contents: Buffer;
    params.checkDeadline?.();
    try {
      contents = await fs.readFile(fullPath);
    } catch {
      if (params.isPotentialName(name)) {
        params.errors?.push({ source: fullPath, message: "Service path could not be inspected." });
      }
      continue;
    }
    out.push({ entry, name, fullPath, contents });
  }
  return out;
}

export function isLegacyLabel(label: string): boolean {
  const lower = normalizeLowercaseStringOrEmpty(label);
  return lower.includes("clawdbot");
}

export async function scanSystemdDir(params: {
  dir: string;
  checkDeadline?: () => void;
  scope: "user" | "system";
  userHome?: string;
  selectedName?: string;
  includeEntry?: (entry: string) => boolean;
  errors?: ServiceFileInspectionError[];
}): Promise<ScannedGatewayService[]> {
  const results: ScannedGatewayService[] = [];
  const candidates = await collectServiceFiles({
    dir: params.dir,
    checkDeadline: params.checkDeadline,
    extension: ".service",
    includeEntry: params.includeEntry,
    isPotentialName: (name) => isPotentialGatewayServiceName(name, "linux", params.selectedName),
    errors: params.errors,
  });

  for (const { entry, name, fullPath, contents: bytes } of candidates) {
    const unit = parseSystemdServiceDirectives(bytes.toString("utf8"));
    const serviceMarker = hasGatewayServiceMarker(unit.environment);
    const marker = serviceMarker ? "openclaw" : detectSystemdServiceMarker(unit, params.userHome);
    if (!marker) {
      continue;
    }
    const legacy = marker === "clawdbot" && unit.execStart.length === 1 && !unit.hasBindPaths;
    results.push({
      platform: "linux",
      label: entry,
      detail: `unit: ${fullPath}`,
      sourcePath: fullPath,
      scope: params.scope,
      marker: legacy || marker === "openclaw" ? marker : undefined,
      legacy,
      managedGateway: !legacy,
      extra:
        name !== resolveGatewaySystemdServiceName() &&
        !(
          marker === "openclaw" &&
          !isLegacyLabel(name) &&
          params.scope === "user" &&
          name === params.selectedName
        ) &&
        !serviceMarker &&
        !(marker === "openclaw" && name.startsWith("openclaw-gateway")),
    });
  }

  return results;
}

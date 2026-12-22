import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import type { PluginDependencyNode } from "../plugins/dependency-graph.js";
import {
  resolvePackageRuntimeExtensionEntries,
  resolvePluginPackageEntryIds,
} from "../plugins/package-entry-resolution.js";
import {
  isTypeScriptPackageEntry,
  listBuiltRuntimeEntryCandidates,
} from "../plugins/package-entrypoints.js";
import { resolvePackageExtensionEntries } from "../plugins/package-manifest.js";
import { parsePluginDependencyReferences } from "../plugins/plugin-dependencies-contract.js";
import { parseJsonWithJson5Fallback } from "../utils/parse-json-compat.js";
import {
  fetchClawHubJson,
  readClawHubBytes,
  withClawHubResponse,
  type ClawHubRequestParams,
} from "./clawhub-client.js";
import { sha256Hex } from "./crypto-digest.js";

function packagePath(value: string) {
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) {
    throw new Error("Plugin entry escapes its package.");
  }
  const normalized = path.posix.normalize(value.replaceAll("\\", "/"));
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new Error("Plugin entry escapes its package.");
  }
  return normalized;
}

export async function fetchClawHubPluginDependencies(
  params: Pick<ClawHubRequestParams, "baseUrl" | "token" | "skipAuth" | "signal"> & {
    packageName: string;
    version: string;
  },
): Promise<PluginDependencyNode> {
  const basePath = "/api/v1/packages/" + encodeURIComponent(params.packageName);
  const value = await fetchClawHubJson<unknown>({
    ...params,
    path: basePath + "/versions/" + encodeURIComponent(params.version),
  });
  if (
    !isRecord(value) ||
    !isRecord(value.package) ||
    value.package.name !== params.packageName ||
    !isRecord(value.version) ||
    value.version.version !== params.version ||
    !Array.isArray(value.version.files)
  ) {
    throw new Error("ClawHub did not return the selected plugin version and file inventory.");
  }
  const files = value.version.files;
  const readVerified = async (name: string) => {
    const candidates = files.filter(
      (file) =>
        isRecord(file) &&
        typeof file.path === "string" &&
        [name, "package/" + name].includes(packagePath(file.path)),
    );
    const file = candidates[0];
    if (
      candidates.length !== 1 ||
      !isRecord(file) ||
      typeof file.path !== "string" ||
      typeof file.size !== "number" ||
      !Number.isSafeInteger(file.size) ||
      file.size <= 0 ||
      file.size > 256 * 1024 ||
      typeof file.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(file.sha256)
    ) {
      throw new Error(
        "The selected plugin needs one integrity-verified " + name + " for dependency review.",
      );
    }
    const size = file.size;
    const bytes = await withClawHubResponse(
      {
        ...params,
        path: basePath + "/file",
        search: { path: file.path, version: params.version },
        headers: { Accept: "application/octet-stream" },
      },
      async ({ response }) => {
        if (!response.ok) {
          throw new Error("Plugin dependency manifest is unavailable.");
        }
        return readClawHubBytes({
          response,
          maxBytes: size,
          timeoutMs: 30_000,
          resourceLabel: "plugin dependency manifest",
        });
      },
    );
    if (bytes.length !== size || sha256Hex(bytes) !== file.sha256) {
      throw new Error("Plugin dependency manifest failed integrity verification.");
    }
    return {
      path: packagePath(file.path),
      content: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    };
  };
  const manifest = await readVerified("openclaw.plugin.json");
  const raw: unknown = parseJsonWithJson5Fallback(manifest.content);
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id.trim() || raw.id !== raw.id.trim()) {
    throw new Error("Plugin dependency manifest has no valid runtime identity.");
  }
  const packageFile = await readVerified("package.json");
  const root = manifest.path.slice(0, -"openclaw.plugin.json".length);
  if (packageFile.path !== root + "package.json") {
    throw new Error("Plugin metadata files have inconsistent package roots.");
  }
  const pkg: unknown = JSON.parse(packageFile.content);
  if (
    !isRecord(pkg) ||
    pkg.name !== params.packageName ||
    pkg.version !== params.version ||
    !isRecord(pkg.openclaw) ||
    !Array.isArray(pkg.openclaw.extensions) ||
    !pkg.openclaw.extensions.every((entry) => typeof entry === "string")
  ) {
    throw new Error("Plugin package metadata does not match the selected release.");
  }
  let runtimeExtensions: string[] | undefined;
  if (Array.isArray(pkg.openclaw.runtimeExtensions)) {
    if (!pkg.openclaw.runtimeExtensions.every((entry) => typeof entry === "string")) {
      throw new Error("Plugin runtime entry metadata is invalid.");
    }
    runtimeExtensions = pkg.openclaw.runtimeExtensions;
  }
  const packageManifest = {
    name: pkg.name,
    version: pkg.version,
    openclaw: { extensions: pkg.openclaw.extensions, runtimeExtensions },
  };
  const extensions = resolvePackageExtensionEntries(packageManifest);
  if (extensions.status !== "ok") {
    throw new Error("Plugin package has no valid extension entries.");
  }
  const runtime = resolvePackageRuntimeExtensionEntries({
    manifest: packageManifest,
    extensions: extensions.entries,
  });
  if (!runtime.ok) {
    throw new Error(runtime.error);
  }
  const inventory = new Set(
    files.flatMap((file) =>
      isRecord(file) && typeof file.path === "string" && packagePath(file.path).startsWith(root)
        ? [packagePath(file.path).slice(root.length)]
        : [],
    ),
  );
  const sources = extensions.entries.map((entryPath, index) => {
    const entry = packagePath(entryPath);
    const explicit = runtime.runtimeExtensions[index];
    const candidates = explicit
      ? [packagePath(explicit)]
      : [...listBuiltRuntimeEntryCandidates(entry).map(packagePath), entry];
    const source = candidates.find((candidate) => inventory.has(candidate));
    if (!source || (!explicit && isTypeScriptPackageEntry(source))) {
      throw new Error("Plugin runtime entry is unavailable: " + entryPath);
    }
    return { entryPath, source };
  });
  const resolved = resolvePluginPackageEntryIds(raw.id, extensions.entries, sources);
  const runtimeIds = resolved.entries.map((entry) => entry.idHint);
  if (
    resolved.collisions.length ||
    new Set(runtimeIds.map((id) => id.toLowerCase())).size !== runtimeIds.length
  ) {
    throw new Error("Plugin runtime entry identities collide.");
  }
  return {
    id: raw.id,
    ref: params.packageName,
    version: params.version,
    ...(extensions.entries.length > 1 ? { runtimeIds } : {}),
    requiresPlugins: normalizeTrimmedStringList(raw.requiresPlugins),
    pluginDependencies: parsePluginDependencyReferences(raw.pluginDependencies),
  };
}

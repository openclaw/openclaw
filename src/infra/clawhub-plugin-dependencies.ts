import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import type { PluginDependencyNode } from "../plugins/dependency-graph.js";
import { parsePluginDependencyReferences } from "../plugins/plugin-dependencies-contract.js";
import { parseJsonWithJson5Fallback } from "../utils/parse-json-compat.js";
import {
  fetchClawHubJson,
  readClawHubBytes,
  withClawHubResponse,
  type ClawHubRequestParams,
} from "./clawhub-client.js";
import { sha256Hex } from "./crypto-digest.js";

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
  const manifests = value.version.files.filter((file) => {
    if (!isRecord(file) || typeof file.path !== "string") {
      return false;
    }
    const path = file.path.replace(/^(?:\.\/)+/u, "");
    return path === "openclaw.plugin.json" || path === "package/openclaw.plugin.json";
  });
  const manifest = manifests[0];
  if (
    manifests.length !== 1 ||
    !isRecord(manifest) ||
    typeof manifest.path !== "string" ||
    !Number.isSafeInteger(manifest.size) ||
    typeof manifest.size !== "number" ||
    manifest.size <= 0 ||
    manifest.size > 256 * 1024 ||
    typeof manifest.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(manifest.sha256)
  ) {
    throw new Error(
      "The selected plugin needs one integrity-verified manifest for dependency review.",
    );
  }
  const size = manifest.size;
  const bytes = await withClawHubResponse(
    {
      ...params,
      path: basePath + "/file",
      search: { path: manifest.path, version: params.version },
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
  if (bytes.length !== manifest.size || sha256Hex(bytes) !== manifest.sha256) {
    throw new Error("Plugin dependency manifest failed integrity verification.");
  }
  const raw: unknown = parseJsonWithJson5Fallback(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  );
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id.trim() || raw.id !== raw.id.trim()) {
    throw new Error("Plugin dependency manifest has no valid runtime identity.");
  }
  return {
    id: raw.id,
    ref: params.packageName,
    version: params.version,
    requiresPlugins: normalizeTrimmedStringList(raw.requiresPlugins),
    pluginDependencies: parsePluginDependencyReferences(raw.pluginDependencies),
  };
}

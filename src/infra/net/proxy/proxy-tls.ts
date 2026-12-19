import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ProxyConfig } from "../../../config/zod-schema.proxy.js";
import { formatErrorMessage } from "../../errors.js";

export type ManagedProxyTlsOptions = Readonly<{
  ca?: string;
}>;

export function resolveManagedProxyCaFileForUrl(params: {
  proxyUrl: string | undefined;
  config?: ProxyConfig;
  caFileOverride?: string;
}): string | undefined {
  if (!params.proxyUrl || URL.parse(params.proxyUrl)?.protocol !== "https:") {
    return undefined;
  }
  return (
    normalizeOptionalString(params.caFileOverride) ??
    normalizeOptionalString(params.config?.tls?.caFile)
  );
}

export async function loadManagedProxyTlsOptions(
  caFile: string | undefined,
): Promise<ManagedProxyTlsOptions | undefined> {
  if (!caFile) {
    return undefined;
  }
  try {
    return { ca: await readFile(caFile, "utf8") };
  } catch (err) {
    throw new Error(`proxy CA file could not be read (${caFile}): ${formatErrorMessage(err)}`, {
      cause: err,
    });
  }
}

export function loadManagedProxyTlsOptionsSync(
  caFile: string | undefined,
): ManagedProxyTlsOptions | undefined {
  if (!caFile) {
    return undefined;
  }
  try {
    return { ca: readFileSync(caFile, "utf8") };
  } catch (err) {
    throw new Error(`proxy CA file could not be read (${caFile}): ${formatErrorMessage(err)}`, {
      cause: err,
    });
  }
}

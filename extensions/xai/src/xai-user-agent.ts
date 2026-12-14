import { OPENCLAW_VERSION as PACKAGE_VERSION } from "openclaw/plugin-sdk/agent-harness-registration";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";

const ORIGINATOR = "openclaw";
const UNUSABLE_PACKAGE_VERSION = "0.0.0";
const FALLBACK_VERSION = "unknown";

function resolveXaiUserAgentVersion(): string {
  const envVersion = normalizeOptionalString(process.env.OPENCLAW_VERSION);
  if (envVersion) {
    return envVersion;
  }
  const packageVersion = normalizeOptionalString(PACKAGE_VERSION);
  if (packageVersion && packageVersion !== UNUSABLE_PACKAGE_VERSION) {
    return packageVersion;
  }
  return normalizeOptionalString(process.env.npm_package_version) ?? FALLBACK_VERSION;
}

export function xaiUserAgent(): string {
  return `${ORIGINATOR}/${resolveXaiUserAgentVersion()}`;
}

export function xaiUserAgentHeaderFor(baseUrl: string | undefined): Record<string, string> {
  if (baseUrl && URL.parse(baseUrl)?.hostname === "api.x.ai") {
    return { "User-Agent": xaiUserAgent() };
  }
  return {};
}

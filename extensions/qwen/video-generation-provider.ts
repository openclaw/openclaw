import { buildDashscopeVideoGenerationProvider } from "openclaw/plugin-sdk/video-generation";
import { isQwenCodingPlanBaseUrl } from "./models.js";

const DEFAULT_QWEN_VIDEO_BASE_URL = "https://dashscope-intl.aliyuncs.com";

function isQwenVideoEndpointSupported(baseUrl: string | undefined): boolean {
  if (isQwenCodingPlanBaseUrl(baseUrl)) {
    return false;
  }
  const hostname = URL.parse(baseUrl ?? DEFAULT_QWEN_VIDEO_BASE_URL)?.hostname;
  return !/^token-plan\..+\.maas\.aliyuncs\.com\.?$/iu.test(hostname ?? "");
}

function resolveDashscopeAigcApiBaseUrl(baseUrl: string): string {
  const url = URL.parse(baseUrl);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
    throw new Error(
      "Invalid Qwen video URL. Enter a complete URL starting with https:// or http://.",
    );
  }
  const hostname = url.hostname.toLowerCase().replace(/\.+$/u, "");
  if (
    /(?:^|\.)dashscope(?:-[^.]+)?\.aliyuncs\.com$/u.test(hostname) ||
    hostname.endsWith(".maas.aliyuncs.com")
  ) {
    return url.origin;
  }
  return url.toString().replace(/\/+$/u, "");
}

export const qwenVideoGenerationProvider = buildDashscopeVideoGenerationProvider({
  providerId: "qwen",
  label: "Qwen Cloud",
  taskLabel: "Qwen",
  apiKeyLabel: "Qwen",
  defaultBaseUrl: DEFAULT_QWEN_VIDEO_BASE_URL,
  resolveAigcBaseUrl: resolveDashscopeAigcApiBaseUrl,
  credentialPolicy: {
    // Coding/Token Plan subscriptions use the same provider id but do not include Wan models.
    acceptsApiKey: (apiKey) => !apiKey.trim().startsWith("sk-sp-"),
    acceptsBaseUrl: isQwenVideoEndpointSupported,
    unsupportedMessage:
      "Qwen Wan video generation requires a Standard DashScope endpoint and a same-region Standard API key; Coding Plan and Token Plan credentials are not supported.",
  },
});

import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";

export const PUBLIC_GITHUB_COPILOT_DOMAIN = "github.com";
const GHE_DATA_RESIDENCY_HOST = /^[a-z0-9-]+\.ghe\.com$/;

export function isSupportedGithubCopilotDomain(raw: string | undefined | null): boolean {
  const trimmed = (raw ?? "").trim().toLowerCase();
  if (!trimmed) {
    return true;
  }
  return (
    /^[a-z0-9.-]+$/.test(trimmed) &&
    (trimmed === PUBLIC_GITHUB_COPILOT_DOMAIN || GHE_DATA_RESIDENCY_HOST.test(trimmed))
  );
}

export function normalizeGithubCopilotDomain(raw: string | undefined | null): string {
  const trimmed = (raw ?? "").trim().toLowerCase();
  return trimmed && isSupportedGithubCopilotDomain(trimmed)
    ? trimmed
    : PUBLIC_GITHUB_COPILOT_DOMAIN;
}

export function normalizeGithubCopilotOAuthScope(raw: string | undefined): string | undefined {
  if (!raw) {
    return PUBLIC_GITHUB_COPILOT_DOMAIN;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const hostname = URL.parse(trimmed.includes("://") ? trimmed : `https://${trimmed}`)?.hostname;
  return hostname && isSupportedGithubCopilotDomain(hostname)
    ? normalizeGithubCopilotDomain(hostname)
    : undefined;
}

function readConfiguredGithubCopilotDomain(config?: OpenClawConfig): string | undefined {
  const value = config?.models?.providers?.["github-copilot"]?.params?.githubDomain;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function resolveGithubCopilotDomain(params?: {
  env?: NodeJS.ProcessEnv;
  explicit?: string;
  config?: OpenClawConfig;
}): string {
  const env = params?.env ?? process.env;
  const fromEnv = env.COPILOT_GITHUB_DOMAIN?.trim();
  if (fromEnv) {
    return normalizeGithubCopilotDomain(fromEnv);
  }
  if (params?.explicit) {
    return normalizeGithubCopilotDomain(params.explicit);
  }
  return normalizeGithubCopilotDomain(readConfiguredGithubCopilotDomain(params?.config));
}

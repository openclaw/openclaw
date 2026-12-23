import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { defineCodexBuildState } from "../build-state.js";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import type { CodexAppServerClient } from "./client.js";
import {
  CODEX_MODEL_CACHE_TTL_MS,
  newerCodexModelListing,
  type CodexModelListing,
  type CodexAppServerModel,
} from "./models.js";

export class CodexAccessProgramUnavailableError extends Error {}

export function resolveCodexCyberAccessProgram(
  params: CodexRunAttemptParams,
): "standard" | "daybreakBlue" | "daybreakRed" | undefined {
  const configured = params.runtimePlan?.transport.resolveExtraParams().accessPrograms;
  const programs = asOptionalRecord(configured);
  if (
    configured !== undefined &&
    (!programs ||
      Object.keys(programs).some((key) => key !== "cyber") ||
      (programs.cyber !== undefined &&
        programs.cyber !== "standard" &&
        programs.cyber !== "daybreak_blue" &&
        programs.cyber !== "daybreak_red"))
  ) {
    throw new Error(
      'OpenAI params.accessPrograms must be {} or { cyber: "standard" | "daybreak_blue" | "daybreak_red" }.',
    );
  }
  const program = params.cyberAccessProgram ?? programs?.cyber;
  return program === "daybreak_blue"
    ? "daybreakBlue"
    : program === "daybreak_red"
      ? "daybreakRed"
      : program === "standard"
        ? "standard"
        : undefined;
}

export type CodexAccessProgramCatalog = CodexModelListing & {
  account: string;
  models: readonly CodexAppServerModel[];
  isCurrent: () => boolean;
};

const accessProgramCatalogs = defineCodexBuildState(
  "openclaw.codexAccessProgramCatalogs",
  () => new WeakMap<CodexAppServerClient, CodexAccessProgramCatalog>(),
)();

export function rememberCodexAccessProgramCatalog(
  client: CodexAppServerClient,
  catalog: CodexAccessProgramCatalog,
): void {
  const previous = readCodexAccessProgramCatalog(client);
  if (catalog.isCurrent() && (!previous || newerCodexModelListing(catalog, previous))) {
    accessProgramCatalogs.set(client, catalog);
  }
}

export function readCodexAccessProgramCatalog(
  client: CodexAppServerClient,
): CodexAccessProgramCatalog | undefined {
  const catalog = accessProgramCatalogs.get(client);
  return catalog?.isCurrent() && performance.now() - catalog.listedAt < CODEX_MODEL_CACHE_TTL_MS
    ? catalog
    : undefined;
}

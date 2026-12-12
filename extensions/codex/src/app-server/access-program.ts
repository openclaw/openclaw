import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { defineCodexBuildState } from "../build-state.js";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import type { CodexAppServerClient } from "./client.js";
import type { CodexAppServerModel } from "./models.js";

/** A local admission failure, not a failed model request or credential. */
export class CodexAccessProgramUnavailableError extends Error {}

/** Session override wins; an empty model setting leaves the native default unchanged. */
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

export const CODEX_MODEL_CACHE_TTL_MS = 300_000;

export type CodexAccessProgramCatalog = {
  account: string;
  models: readonly CodexAppServerModel[];
  listedAt: number;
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
  if (catalog.isCurrent()) {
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

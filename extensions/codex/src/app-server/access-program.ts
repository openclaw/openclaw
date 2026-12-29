import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { defineCodexBuildState } from "../build-state.js";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import type { CodexAppServerClient } from "./client.js";
import {
  CODEX_MODEL_CACHE_TTL_MS,
  newerCodexModelListing,
  mergeCodexAudioInputs,
  type CodexAudioInputs,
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
  unverifiedAudio?: boolean;
  audioInputs?: CodexAudioInputs;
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
  if (!catalog.isCurrent() || performance.now() - catalog.listedAt >= CODEX_MODEL_CACHE_TTL_MS) {
    return;
  }
  const previous = readCodexAccessProgramCatalog(client);
  const newest = !previous || newerCodexModelListing(catalog, previous);
  if (!newest && previous.account !== catalog.account) {
    return;
  }
  const audioInputs = mergeCodexAudioInputs(
    catalog,
    catalog.models,
    previous?.account === catalog.account ? previous.audioInputs : undefined,
  );
  accessProgramCatalogs.set(client, { ...(newest ? catalog : previous), audioInputs });
}

export function readCodexAccessProgramCatalog(
  client: CodexAppServerClient,
): CodexAccessProgramCatalog | undefined {
  const catalog = accessProgramCatalogs.get(client);
  return catalog?.isCurrent() && performance.now() - catalog.listedAt < CODEX_MODEL_CACHE_TTL_MS
    ? catalog
    : undefined;
}

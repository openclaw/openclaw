import type { OpenClawConfig } from "./types.openclaw.js";

/** Selects whether a mutation starts from runtime or source config shape. */
export type ConfigMutationBase = "runtime" | "source";

export type ConfigSetTransitionCheck = (before: OpenClawConfig, after: OpenClawConfig) => void;

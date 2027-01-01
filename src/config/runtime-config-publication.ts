import type { OpenClawConfig } from "./types.openclaw.js";

export const runtimeConfigPublication: {
  current?: { config: OpenClawConfig; revision: object };
} = {};

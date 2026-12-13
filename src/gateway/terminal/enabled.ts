import type { OpenClawConfig } from "../../config/types.openclaw.js";

export function isTerminalConfigEnabled(config: OpenClawConfig | undefined): boolean {
  return config?.gateway?.terminal?.enabled !== false;
}

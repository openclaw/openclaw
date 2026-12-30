import { createRequire } from "node:module";
import type * as PlaywrightCore from "playwright-core";

const require = createRequire(import.meta.url);

export function getPlaywrightCore(): typeof PlaywrightCore {
  return require("playwright-core") as typeof PlaywrightCore;
}

export function getPlaywrightUserAgent(): string {
  return (
    require("playwright-core/lib/coreBundle") as { getUserAgent: () => string }
  ).getUserAgent();
}

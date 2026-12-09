import path from "node:path";
import { describe, expect, it } from "vitest";
import { deriveGlobalDotEnvPaths } from "./dotenv-global-paths.js";

describe("deriveGlobalDotEnvPaths", () => {
  const home = path.join(path.sep, "home", "user");
  const defaultStateEnv = path.join(home, ".openclaw", ".env");
  const gatewayEnv = path.join(home, ".config", "openclaw", "gateway.env");

  it("includes the gateway.env fallback when using the default state dir", () => {
    const result = deriveGlobalDotEnvPaths({
      stateEnvPath: defaultStateEnv,
      home,
      env: {},
    });
    expect(result.globalEnvPaths).toEqual([defaultStateEnv]);
    expect(result.gatewayEnvPath).toBe(gatewayEnv);
  });

  it("keeps the gateway.env fallback when only HOME is set", () => {
    // Mirrors the Ubuntu fresh-install case: no OPENCLAW_STATE_DIR override.
    const result = deriveGlobalDotEnvPaths({
      stateEnvPath: defaultStateEnv,
      home,
      env: { HOME: home },
    });
    expect(result.gatewayEnvPath).toBe(gatewayEnv);
  });

  it("omits the gateway.env fallback for an explicit non-default state dir", () => {
    const customStateEnv = path.join(path.sep, "srv", "openclaw", ".env");
    const result = deriveGlobalDotEnvPaths({
      stateEnvPath: customStateEnv,
      home,
      env: { OPENCLAW_STATE_DIR: path.dirname(customStateEnv) },
    });
    expect(result.globalEnvPaths).toEqual([customStateEnv]);
    expect(result.gatewayEnvPath).toBeUndefined();
  });

  it("keeps the fallback when OPENCLAW_STATE_DIR points at the default state dir", () => {
    const result = deriveGlobalDotEnvPaths({
      stateEnvPath: defaultStateEnv,
      home,
      env: { OPENCLAW_STATE_DIR: path.dirname(defaultStateEnv) },
    });
    expect(result.gatewayEnvPath).toBe(gatewayEnv);
  });

  it("deduplicates additional env paths against the state .env", () => {
    const extra = path.join(path.sep, "etc", "openclaw", "extra.env");
    const result = deriveGlobalDotEnvPaths({
      stateEnvPath: defaultStateEnv,
      home,
      env: {},
      additionalEnvPaths: [extra, defaultStateEnv],
    });
    expect(result.globalEnvPaths).toEqual([defaultStateEnv, extra]);
    expect(result.gatewayEnvPath).toBe(gatewayEnv);
  });
});

import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { checkGatewayWsBrowserOrigin } from "./origin-check.js";
import {
  applyRuntimeControlUiOrigins,
  maybeSeedControlUiAllowedOriginsAtStartup,
} from "./startup-control-ui-origins.js";

describe("maybeSeedControlUiAllowedOriginsAtStartup", () => {
  it("applies origins seeded from runtime bind and port without persisting config", () => {
    const log = { info: vi.fn(), warn: vi.fn() };

    const result = maybeSeedControlUiAllowedOriginsAtStartup({
      config: { gateway: {} },
      log,
      runtimeBind: "lan",
      runtimePort: 3000,
    });

    const expectedOrigins = ["http://localhost:3000", "http://127.0.0.1:3000"];
    expect(result.seededAllowedOrigins).toBe(true);
    expect(result.config.gateway?.controlUi?.allowedOrigins).toEqual(expectedOrigins);
    expect(log.info).toHaveBeenCalledWith(
      'gateway: seeded gateway.controlUi.allowedOrigins ["http://localhost:3000","http://127.0.0.1:3000"] for bind=lan (required since v2026.2.26; see issue #29385). Applied for this runtime without writing config; add other origins to gateway.controlUi.allowedOrigins if needed.',
    );
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.each<OpenClawConfig>([
    { gateway: { controlUi: { allowedOrigins: [] } } },
    { gateway: { controlUi: { allowedOrigins: ["https://control.example.com"] } } },
    { gateway: { publicOrigin: "https://control.example.com" } },
  ])("does not rewrite an already configured origin policy: %j", (config) => {
    const log = { info: vi.fn(), warn: vi.fn() };

    const result = maybeSeedControlUiAllowedOriginsAtStartup({
      config,
      log,
      runtimeBind: "lan",
      runtimePort: 3000,
    });

    expect(result.config).toBe(config);
    expect(result.seededAllowedOrigins).toBe(false);
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.each([undefined, "https://old.example.test"])(
    "admits the published port and reloads publicOrigin=%s",
    (publicOrigin) => {
      const mapped = "http://localhost:29683";
      const accepts = (config: OpenClawConfig, origin: string) =>
        checkGatewayWsBrowserOrigin(
          { origin, requestHost: new URL(origin).host, isLocalClient: false },
          config,
        ).ok;
      const config = { gateway: { publicOrigin } };
      const startup = maybeSeedControlUiAllowedOriginsAtStartup({
        config,
        log: { info: vi.fn(), warn: vi.fn() },
        runtimeBind: "lan",
        runtimePort: 18789,
        publishedPort: 29683,
      });
      expect(accepts(startup.config, mapped)).toBe(true);
      expect(accepts(startup.config, "http://127.0.0.1:29683")).toBe(true);
      expect(config.gateway).toEqual({ publicOrigin });
      expect(accepts(startup.config, "https://old.example.test")).toBe(publicOrigin !== undefined);

      const rotated = applyRuntimeControlUiOrigins(
        { gateway: { publicOrigin: "https://new.example.test" } },
        startup.runtimeOrigins,
      );
      expect(accepts(rotated, mapped)).toBe(true);
      expect(accepts(rotated, "https://new.example.test")).toBe(true);
      expect(accepts(rotated, "https://old.example.test")).toBe(false);
      for (const allowedOrigins of [[], ["https://explicit.example.test"]]) {
        const explicit = { gateway: { controlUi: { allowedOrigins } } };
        expect(applyRuntimeControlUiOrigins(explicit, startup.runtimeOrigins)).toBe(explicit);
        expect(accepts(explicit, mapped)).toBe(false);
      }
    },
  );

  it("keeps the published port out of trusted-proxy defaults", () => {
    const config: OpenClawConfig = {
      gateway: { publicOrigin: "https://proxy.example.test", auth: { mode: "trusted-proxy" } },
    };
    const startup = maybeSeedControlUiAllowedOriginsAtStartup({
      config,
      log: { info: vi.fn(), warn: vi.fn() },
      runtimeBind: "lan",
      runtimePort: 18789,
      publishedPort: 29683,
    });
    expect(startup.config).toBe(config);
    expect(applyRuntimeControlUiOrigins(config, startup.runtimeOrigins)).toBe(config);
  });
});

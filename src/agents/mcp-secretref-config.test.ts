import { afterEach, expect, it } from "vitest";
import {
  createConfigResolutionFacts,
  setConfigResolutionFacts,
} from "../config/resolution-facts.js";
import { captureRuntimeConfigWithSource } from "../config/runtime-config-capture-state.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { sealSecretSentinel } from "../secrets/sentinel.js";
import { normalizeCodexMcpServerConfig } from "./codex-mcp-config.js";
import { resolveMcpSecretRefServerNames } from "./mcp-secretref-config.js";

afterEach(() => clearRuntimeConfigSnapshot());

it("uses the captured source, including resolved shorthand facts, after another config is published", () => {
  const source: OpenClawConfig = {
    mcp: {
      servers: {
        "a.b": { command: "mcp", env: { TOKEN: "resolved-value" } },
        header: { url: "https://mcp.example", headers: { Authorization: "${HEADER_TOKEN}" } },
        literal: { command: "mcp", env: { TOKEN: "${DECODED_LITERAL}" } },
        disabled: { enabled: false, command: "mcp", env: { TOKEN: "${DISABLED}" } },
      },
    },
  };
  setConfigResolutionFacts(
    source,
    createConfigResolutionFacts(
      [],
      new Map([
        ["mcp.servers.header.headers.Authorization", "HEADER_TOKEN"],
        ["mcp.servers.disabled.env.TOKEN", "DISABLED"],
      ]),
      undefined,
      new Map([['mcp.servers["a.b"].env.TOKEN', "ENV_TOKEN"]]),
    ),
  );
  const captured = captureRuntimeConfigWithSource(source, source);
  setRuntimeConfigSnapshot({ mcp: { servers: {} } });
  expect(resolveMcpSecretRefServerNames(captured)).toEqual(["a.b", "header"]);
  expect(
    resolveMcpSecretRefServerNames(captured, { mcpServers: { "a.b": false, disabled: true } }),
  ).toEqual(["header", "disabled"]);
});

it.each(["env", "headers"] as const)(
  "rejects a reference or process-local sentinel at the Codex %s serialization boundary",
  (field) => {
    const sentinel = sealSecretSentinel("synthetic-upstream", { label: "mcp:test" });
    expect(() =>
      normalizeCodexMcpServerConfig("protected", {
        command: "mcp",
        [field]: { TOKEN: { source: "env", provider: "default", id: "MCP_TOKEN" } },
      }),
    ).toThrow("Gateway-managed secret delivery");
    expect(() =>
      normalizeCodexMcpServerConfig("protected", {
        command: "mcp",
        [field]: { TOKEN: sentinel },
      }),
    ).toThrow("Gateway-managed secret delivery");
  },
);

it("does not infer SecretRefs from bare, braced, or escaped scalar strings", () => {
  const config: OpenClawConfig = {
    mcp: {
      servers: {
        scalar: {
          command: "mcp",
          env: { BARE: "$TOKEN", BRACED: "${TOKEN}", ESCAPED: "$${TOKEN}" },
          headers: { Authorization: "Bearer ${TOKEN}" },
        },
      },
    },
  };
  expect(resolveMcpSecretRefServerNames(config)).toEqual([]);
  setConfigResolutionFacts(config, createConfigResolutionFacts([]));
  expect(resolveMcpSecretRefServerNames(config)).toEqual([]);
});

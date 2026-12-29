import path from "node:path";
import acpCorePackageJson from "../../packages/acp-core/package.json" with { type: "json" };
import normalizationCorePackageJson from "../../packages/normalization-core/package.json" with { type: "json" };
import { pluginSdkSubpaths } from "../../scripts/lib/plugin-sdk-entries.mts";
import privateLocalOnlyPluginSdkSubpaths from "../../scripts/lib/plugin-sdk-private-local-only-subpaths.json" with { type: "json" };
import { createVitestSourcePackageAliases } from "./vitest.source-package-alias.ts";

const sourcePluginSdkSubpaths = [
  ...new Set([...pluginSdkSubpaths, ...privateLocalOnlyPluginSdkSubpaths]),
].toSorted((left, right) => left.localeCompare(right));

export function createVitestResolveConfig(repoRoot: string) {
  const { sourcePackageAlias, sourcePackageAliasesFromExports } =
    createVitestSourcePackageAliases(repoRoot);

  return {
    alias: [
      {
        find: /^zod$/u,
        replacement: path.join(repoRoot, "test", "vitest", "zod-runtime.ts"),
      },
      {
        find: /^undici$/u,
        replacement: "undici/index.js",
      },
      {
        find: /^ws$/u,
        replacement: path.join(repoRoot, "node_modules", "ws", "wrapper.mjs"),
      },
      {
        find: "discord-api-types/v10",
        replacement: path.join(
          repoRoot,
          "extensions",
          "discord",
          "test",
          "discord-api-types-v10-runtime.ts",
        ),
      },
      {
        find: "discord-api-types/payloads/v10",
        replacement: path.join(
          repoRoot,
          "extensions",
          "discord",
          "test",
          "discord-api-types-payloads-v10-runtime.ts",
        ),
      },
      {
        find: "@openclaw/qa-channel/api.js",
        replacement: path.join(repoRoot, "extensions", "qa-channel", "api.ts"),
      },
      {
        find: "@openclaw/discord/api.js",
        replacement: path.join(repoRoot, "extensions", "discord", "api.ts"),
      },
      {
        find: "@openclaw/matrix/test-api.js",
        replacement: path.join(repoRoot, "extensions", "matrix", "test-api.ts"),
      },
      {
        find: "@openclaw/memory-core/api.js",
        replacement: path.join(repoRoot, "extensions", "memory-core", "api.ts"),
      },
      {
        find: "@openclaw/slack/api.js",
        replacement: path.join(repoRoot, "extensions", "slack", "api.ts"),
      },
      {
        find: "@openclaw/slack/test-api.js",
        replacement: path.join(repoRoot, "extensions", "slack", "test-api.ts"),
      },
      {
        find: "@openclaw/whatsapp/api.js",
        replacement: path.join(repoRoot, "extensions", "whatsapp", "api.ts"),
      },
      sourcePackageAlias("gateway-client", "browser"),
      sourcePackageAlias("gateway-client", "readiness"),
      sourcePackageAlias("gateway-client", "scope-upgrade"),
      sourcePackageAlias("gateway-client", "timeouts"),
      sourcePackageAlias("gateway-client", "websocket-data"),
      sourcePackageAlias("gateway-client"),
      {
        find: "@openclaw/gateway-protocol/client-info",
        replacement: path.join(repoRoot, "packages", "gateway-protocol", "src", "client-info.ts"),
      },
      {
        find: "@openclaw/gateway-protocol/connect-error-details",
        replacement: path.join(
          repoRoot,
          "packages",
          "gateway-protocol",
          "src",
          "connect-error-details.ts",
        ),
      },
      {
        find: "@openclaw/gateway-protocol/frame-guards",
        replacement: path.join(repoRoot, "packages", "gateway-protocol", "src", "frame-guards.ts"),
      },
      {
        find: "@openclaw/gateway-protocol/gateway-error-details",
        replacement: path.join(
          repoRoot,
          "packages",
          "gateway-protocol",
          "src",
          "gateway-error-details.ts",
        ),
      },
      {
        find: "@openclaw/gateway-protocol/restart-unavailable",
        replacement: path.join(
          repoRoot,
          "packages",
          "gateway-protocol",
          "src",
          "restart-unavailable.ts",
        ),
      },
      {
        find: "@openclaw/gateway-protocol/schema",
        replacement: path.join(repoRoot, "packages", "gateway-protocol", "src", "schema.ts"),
      },
      sourcePackageAlias("gateway-protocol", "session-row-deltas"),
      sourcePackageAlias("gateway-protocol", "startup-unavailable"),
      sourcePackageAlias("gateway-protocol", "system-agent-context"),
      sourcePackageAlias("gateway-protocol", "version"),
      sourcePackageAlias("gateway-protocol"),
      {
        find: "@openclaw/ai/internal/model-request-body",
        replacement: path.join(
          repoRoot,
          "packages",
          "ai",
          "src",
          "transports",
          "model-request-body.ts",
        ),
      },
      {
        find: "@openclaw/ai/internal/session-resources",
        replacement: path.join(repoRoot, "packages", "ai", "src", "session-resources.ts"),
      },
      {
        find: /^@openclaw\/ai\/internal\/(.+)$/,
        replacement: path.join(repoRoot, "packages", "ai", "src", "internal", "$1.ts"),
      },
      {
        find: "@openclaw/ai/diagnostics",
        replacement: path.join(repoRoot, "packages", "ai", "src", "utils", "diagnostics.ts"),
      },
      {
        find: "@openclaw/ai/event-stream",
        replacement: path.join(repoRoot, "packages", "ai", "src", "utils", "event-stream.ts"),
      },
      sourcePackageAlias("ai", "providers"),
      sourcePackageAlias("ai", "types"),
      sourcePackageAlias("ai", "validation"),
      {
        find: /^@openclaw\/ai\/(.+)$/,
        replacement: path.join(repoRoot, "packages", "ai", "src", "$1.ts"),
      },
      sourcePackageAlias("ai"),
      {
        find: "@openclaw/llm-core/diagnostics",
        replacement: path.join(repoRoot, "packages", "llm-core", "src", "utils", "diagnostics.ts"),
      },
      {
        find: "@openclaw/llm-core/event-stream",
        replacement: path.join(repoRoot, "packages", "llm-core", "src", "utils", "event-stream.ts"),
      },
      sourcePackageAlias("llm-core", "validation"),
      sourcePackageAlias("llm-core", "types"),
      sourcePackageAlias("llm-core", "model-contracts/anthropic"),
      sourcePackageAlias("llm-core"),
      sourcePackageAlias("model-catalog-core", "configured-model-refs"),
      sourcePackageAlias("model-catalog-core", "model-catalog-refs"),
      sourcePackageAlias("model-catalog-core", "model-catalog-normalize"),
      sourcePackageAlias("model-catalog-core", "model-catalog-pricing"),
      sourcePackageAlias("model-catalog-core", "model-inference-capabilities"),
      sourcePackageAlias("model-catalog-core", "model-catalog-types"),
      sourcePackageAlias("model-catalog-core", "provider-id"),
      sourcePackageAlias("model-catalog-core", "provider-model-id-normalization"),
      sourcePackageAlias("model-catalog-core", "provider-model-id-normalize"),
      sourcePackageAlias("model-catalog-core"),
      sourcePackageAlias("net-policy", "ip"),
      sourcePackageAlias("net-policy", "ipv4"),
      sourcePackageAlias("net-policy", "redact-sensitive-url"),
      sourcePackageAlias("net-policy", "url-protocol"),
      sourcePackageAlias("net-policy", "url-userinfo"),
      sourcePackageAlias("net-policy"),
      ...sourcePackageAliasesFromExports(
        "normalization-core",
        normalizationCorePackageJson.exports,
      ),
      sourcePackageAlias("markdown-core", "code-spans"),
      sourcePackageAlias("markdown-core", "fences"),
      sourcePackageAlias("media-core", "attachment-classify"),
      sourcePackageAlias("media-core", "base64"),
      sourcePackageAlias("media-core", "constants"),
      sourcePackageAlias("media-core", "content-length"),
      sourcePackageAlias("media-core", "file-name"),
      sourcePackageAlias("media-core", "inbound-path-policy"),
      sourcePackageAlias("media-core", "inline-image-data-url"),
      sourcePackageAlias("media-core", "media-source-url"),
      sourcePackageAlias("media-core", "mime"),
      sourcePackageAlias("media-core", "read-byte-stream-with-limit"),
      sourcePackageAlias("media-core"),
      sourcePackageAlias("retry"),
      sourcePackageAlias("worker-runtime", "worker"),
      sourcePackageAlias("worker-runtime", "lifecycle"),
      sourcePackageAlias("worker-runtime"),
      sourcePackageAlias("session-url-contract", "parse"),
      sourcePackageAlias("session-url-contract", "session-key-normalization"),
      sourcePackageAlias("session-url-contract", "share-build"),
      sourcePackageAlias("session-url-contract", "public-share"),
      sourcePackageAlias("session-url-contract"),
      sourcePackageAlias("workboard-contract"),
      sourcePackageAlias("openclaw-id-protocol", "testing"),
      sourcePackageAlias("openclaw-id-protocol"),
      ...sourcePackageAliasesFromExports("acp-core", acpCorePackageJson.exports),
      {
        find: "#test/session-transcript-lock-runtime",
        replacement: path.join(repoRoot, "src", "plugin-sdk", "session-transcript-lock-runtime.ts"),
      },
      ...sourcePluginSdkSubpaths.map((subpath) => ({
        find: `openclaw/plugin-sdk/${subpath}`,
        replacement: path.join(repoRoot, "src", "plugin-sdk", `${subpath}.ts`),
      })),
      ...pluginSdkSubpaths.map((subpath) => ({
        find: `@openclaw/plugin-sdk/${subpath}`,
        replacement: path.join(repoRoot, "packages", "plugin-sdk", "src", `${subpath}.ts`),
      })),
    ],
  };
}

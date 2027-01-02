import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildTimeoutCatalog } from "../../scripts/generate-operation-timeout-catalog.mts";
import { isConfigurableTimeoutSource } from "../../scripts/lib/changed-path-facts.mjs";

describe("operation timeout catalog", () => {
  it.each(
    Object.entries({
      "scripts/android-screenshots.sh": false,
      "scripts/lib/android-screenshot-diagnostics.sh": false,
      "scripts/android-sips-linux.sh": false,
      "apps/android/scripts/diagnose-session-snooze.sh": false,
      "apps/android/scripts/capture-session-snooze.mjs": false,
      "apps/android/scripts/verify-snooze-emulator-exit.mjs": false,
      "scripts/bench-control-ui-interactions.ts": false,
      "scripts/lib/gateway-bench-browser.ts": false,
      "extensions/browser/scripts/bench-lightweight.ts": false,
      "scripts/test-live-gateway-models-docker.sh": false,
      "scripts/dev/gateway-smoke.ts": false,
      "scripts/agent-plugin-gateway-e2e.ts": false,
      "apps/android/scripts/voice-e2e.sh": false,
      "extensions/qa-lab/src/providers/mock-openai/server.test-harness.ts": false,
      "src/commands/doctor.e2e-harness.ts": false,
      "extensions/qa-lab/src/suite-http-readiness.ts": true,
      "extensions/qa-lab/src/live-transports/discord/channel-e2e-doctor.ts": true,
      "scripts/lib/ci-qa-smoke-scope.mts": true,
      "src/cli/bench-session.ts": true,
      "extensions/benchmark/src/client.ts": true,
      "scripts/lib/android-fastlane.sh": true,
      "apps/android/scripts/build-release-artifacts.ts": true,
      "extensions/browser/src/browser-tool.screenshot.ts": true,
      "src/cli/nodes-screen.ts": true,
    }),
  )("checks and catalogs operation budgets only in production: %s", (file, production) => {
    const key = "OPENCLAW_OPERATION_TIMEOUT_MS";
    const text = file.endsWith(".sh")
      ? 'wait="${OPENCLAW_OPERATION_TIMEOUT_MS:-3000}"'
      : "const wait = process.env.OPENCLAW_OPERATION_TIMEOUT_MS ?? 3000;";
    expect({
      checked: isConfigurableTimeoutSource(file),
      rows: buildTimeoutCatalog([{ file, text }]),
    }).toEqual({
      checked: production,
      rows: production
        ? [{ surface: "env", key, unit: "ms", fallback: 3000, locations: [file + ":1"] }]
        : [],
    });
  });

  it("publishes Gateway and QA controls but not live test harness budgets", () => {
    const files = [
      "src/gateway/live-agent-probes.ts",
      "src/gateway/gateway-cli-backend.live-probe-helpers.ts",
      "src/gateway/server-methods/cron-add.ts",
      "src/gateway/server-methods/session-discussion.ts",
      "scripts/lib/live-docker-auth.sh",
      "extensions/qa-lab/src/live-transports/slack/slack-live.message-observations.ts",
    ];
    const operations = buildTimeoutCatalog([
      ...files.map((file) => ({
        file,
        text: readFileSync(new URL(`../../${file}`, import.meta.url), "utf8"),
      })),
      {
        file: "src/gateway/gateway-cli-backend.live-helpers.ts",
        text: "const wait = process.env.OPENCLAW_CONNECT_TIMEOUT_MS ?? 3000;",
      },
      {
        file: "scripts/lib/codex-live-docker-security.sh",
        text: 'wait="${OPENCLAW_CONTAINER_TIMEOUT:-3s}"',
      },
      {
        file: "scripts/lib/live-gateway.sh",
        text: 'wait="${OPENCLAW_LIVE_RECONNECT_TIMEOUT:-12s}"',
      },
    ])
      .filter((row) => row.surface === "operation" || row.surface === "env")
      .map((row) => [row.key, row.fallback]);

    expect(operations).toEqual([
      ["OPENCLAW_LIVE_RECONNECT_TIMEOUT", 12],
      ["OPENCLAW_QA_TRANSPORT_READY_TIMEOUT_MS", "set by caller or enclosing policy"],
      ["gateway.cron-add-naming", 5000],
      ["gateway.discussion-title-wait", 10_000],
    ]);
  });

  it("does not promote a nested runtime config to a top-level setting", () => {
    const rows = buildTimeoutCatalog(
      [
        {
          file: "src/sandbox.ts",
          text: "use(options.cfg.browser.autoStartTimeoutMs, cfg.gateway.callTimeoutMs ?? 3000);",
        },
      ],
      { properties: { gateway: { properties: { callTimeoutMs: {} } } } },
    );
    expect(rows.map((row) => row.key)).not.toContain("browser.autoStartTimeoutMs");
    expect(rows).toContainEqual(
      expect.objectContaining({ key: "gateway.callTimeoutMs", fallback: 3000 }),
    );
  });

  it("follows resolver bindings, local key maps and forwarding helpers without conflating equal durations", () => {
    const text = [
      'import {resolveTimeoutMs as budget, resolveTimeoutSeconds} from "../config/timeout-defaults.js";',
      'const ms = budget, keys = { request: "rpc.request" } as const;',
      "function read(key: string, fallback: number) { return ms(key, fallback); }",
      "read(keys.request, 2 * 500);",
      'budget("rpc.reply", 1000);',
      'resolveTimeoutSeconds("rpc.reply", costly ? 3 : 10);',
      'function unrelated(budget) { return budget("not.real", 1); }',
      '// budget("comment.only", 2);',
      'const message = \x27budget("string.only", 3)\x27;',
      'Math.min(budget("rpc.reply", 1000), 2000);',
      'function shadow(Math) { return Math.min(budget("rpc.reply", 1000), 5); }',
    ].join("\n");
    const files = [
      { file: "src/rpc/lifecycle.ts", text },
      {
        file: "src/rpc/another.ts",
        text: 'import {resolveTimeoutMs as budget} from "../config/timeout-defaults.js"; budget("rpc.reply", 1000);',
      },
      { file: "src/rpc/lifecycle.test.ts", text: text + '\nbudget("test.only", 9);' },
    ];
    const result = buildTimeoutCatalog(files);
    expect(result).toEqual([
      {
        surface: "operation",
        key: "rpc.reply",
        unit: "ms",
        fallback: 1000,
        maximum: 2000,
        locations: ["src/rpc/lifecycle.ts:10"],
      },
      {
        surface: "operation",
        key: "rpc.reply",
        unit: "ms",
        fallback: 1000,
        locations: ["src/rpc/another.ts:1", "src/rpc/lifecycle.ts:11", "src/rpc/lifecycle.ts:5"],
      },
      {
        surface: "operation",
        key: "rpc.reply",
        unit: "s",
        fallback: "conditional",
        locations: ["src/rpc/lifecycle.ts:6"],
      },
      {
        surface: "operation",
        key: "rpc.request",
        unit: "ms",
        fallback: 1000,
        locations: ["src/rpc/lifecycle.ts:4"],
      },
    ]);
    expect(buildTimeoutCatalog(files.toReversed())).toEqual(result);
  });
  it.each([
    [
      "resolvePackageTimeoutMs",
      "ms",
      1500,
      "../../packages/normalization-core/src/timeout-defaults.ts",
    ],
    [
      "resolvePackageTimeoutSeconds",
      "s",
      2,
      "../../packages/normalization-core/src/timeout-defaults.ts",
    ],
    ["resolvePackageTimeoutMs", "ms", 1500, "@openclaw/normalization-core/timeout-defaults"],
    ["resolvePackageTimeoutSeconds", "s", 2, "@openclaw/normalization-core/timeout-defaults"],
  ] as const)("recognizes an aliased %s (%s, %i) from %s", (name, unit, fallback, source) => {
    const file = "src/rpc/request.ts";
    const text = [
      `import { ${name} as budget } from "${source}";`,
      `budget("rpc.request", ${fallback});`,
    ].join("\n");
    expect(buildTimeoutCatalog([{ file, text }])).toEqual([
      { surface: "operation", key: "rpc.request", unit, fallback, locations: [`${file}:2`] },
    ]);
  });

  it("distinguishes SDK deadlines and caps from unrelated names", () => {
    const file = "extensions/example/src/requests.ts";
    const text = [
      'import { resolveTimeoutMs as budget } from "openclaw/plugin-sdk/time-runtime";',
      'import { resolveVideoOperationTimeoutMs as video } from "openclaw/plugin-sdk/video-generation";',
      'import { resolveTimeoutMs as other } from "./unrelated.js";',
      'Math.min(5000, budget("example.body", 1000));',
      'video("example.video", 60000);',
      'other("example.unrelated", 123);',
    ].join("\n");
    expect(buildTimeoutCatalog([{ file, text }])).toEqual([
      {
        surface: "operation",
        key: "example.body",
        unit: "ms",
        fallback: 1000,
        maximum: 5000,
        locations: [file + ":4"],
      },
      {
        surface: "operation",
        key: "example.video",
        unit: "ms",
        fallback: 60000,
        locations: [file + ":5"],
      },
    ]);
  });

  it("resolves numeric imports and re-exports from the selected sources without running them", () => {
    const files = [
      { file: "src/rpc/constants.ts", text: "export const WAIT_MS = 3 * 1000;" },
      { file: "src/rpc/policy.ts", text: 'export {WAIT_MS as REQUEST_MS} from "./constants.js";' },
      {
        file: "src/rpc/owner.ts",
        text: 'import {resolveTimeoutSeconds} from "../config/timeout-defaults.js"; import {REQUEST_MS as ms} from "./policy.js"; resolveTimeoutSeconds("rpc.wait", ms / 1000);',
      },
    ];
    expect(buildTimeoutCatalog(files.toReversed())).toEqual([
      {
        surface: "operation",
        key: "rpc.wait",
        unit: "s",
        fallback: 3,
        locations: ["src/rpc/owner.ts:1"],
      },
    ]);
  });
  it("keeps Swift probe windows in seconds for interpolated keys", () => {
    const file = "apps/macos/Sources/Discovery.swift";
    const text = 'timeouts.probeWindow("macos.discovery.\\(method)", default: 2.4)';
    expect(buildTimeoutCatalog([{ file, text }])).toEqual([
      {
        surface: "family",
        key: "macos.discovery.{parameter}",
        unit: "s",
        fallback: 2.4,
        locations: [file + ":1"],
      },
    ]);
  });

  it("distinguishes native, UI, CLI, environment and schema controls", () => {
    const entries = buildTimeoutCatalog([
      {
        file: "src/cli/probe.ts",
        text: 'import {resolveTimeoutMs} from "../config/timeout-defaults.js";\ncmd.command("probe").option("--timeout <ms>", "Timeout", String(resolveTimeoutMs("gateway.probe", 2000)));',
      },
      {
        file: "extensions/search/openclaw.plugin.json",
        text: JSON.stringify({
          id: "search",
          configSchema: { properties: { requestTimeoutSeconds: { type: "number", default: 3 } } },
        }),
      },
      {
        file: "apps/ios/Sources/Transfer.swift",
        text: 'NativeTimeouts.seconds(\n "share.http", default: 2.5)\nNativeTimeouts\n  .overrideMilliseconds("share.wait")',
      },
      {
        file: "apps/android/wear-shared/OperationTimeout.kt",
        text: "enum class OperationTimeout {\n  GatewayRead(20_000),\n  WatchRpc(null),\n}\nprivate val watchKeys = setOf(OperationTimeout.WatchRpc)",
      },
      { file: "apps/linux/omarchy/bridge.py", text: 'TIMEOUTS.get("bridge.legacy", 4_000)' },
      { file: "apps/linux/omarchy/bridge.cpp", text: 'timeoutMs("bridge.call", 4000)' },
      {
        file: "apps/macos/Sources/Discovery.swift",
        text: 'timeouts.probeWindow("macos.discovery.serve", default: 2.4)',
      },
      {
        file: "packages/gateway-client/src/read.ts",
        text: 'import {resolvePackageTimeoutMs} from "@openclaw/normalization-core/timeout-defaults"; resolvePackageTimeoutMs("gateway.read", 6000);',
      },
      {
        file: "ui/public/sw.js",
        text: 'function workerTimeout(key, fallback) { return fallback; } workerTimeout("ui.offline.navigation", 10_000);',
      },
      {
        file: "crates/socket/src/lib.rs",
        text: '#[cfg(test)]\nmod tests { crate::operation_timeout("fake.socket", 1); }\nopenclaw_gateway_client::operation_timeout("socket.write", 4_500);',
      },
      { file: "deploy/gateway/compose.yaml", text: "timeout: ${OPENCLAW_HEALTH_TIMEOUT:-5s}" },
      {
        file: "scripts/install.sh",
        text: 'if [[ -n "${OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS:-}" ]]; then wait="$(openclaw_timeout_seconds install.stop 6)"; fi',
      },
      {
        file: "apps/linux/scripts/stage-env.mjs",
        text: 'const runtime = await import("../../../node-runtime-env.mjs"); runtime.resolveTimeoutMs("build.linux.stage-env", 300_000);',
      },
      {
        file: "apps/linux/scripts/stage-runtime.mjs",
        text: 'const runtime = await import("../../../packages/normalization-core/src/timeout-defaults.ts"); runtime.resolvePackageTimeoutMs("build.linux.stage-runtime", 300_000);',
      },
      {
        file: "ui/src/lib/ui-timeouts.ts",
        text: 'function resolveUiRequestTimeoutMs(key, fallback) { return fallback; } resolveUiRequestTimeoutMs("ui.gateway.request", 30_000);',
      },
      {
        file: "ui/src/pages/probe.ts",
        text: 'import {PageRetryWindow} from "./page-retry-window.ts"; new PageRetryWindow("ui.probe", [200]);',
      },
      {
        file: "ui/src/pages/request.ts",
        text: 'import {resolveUiRequestTimeoutMs} from "../lib/ui-timeouts.ts"; resolveUiRequestTimeoutMs("ui.request", 1200);',
      },
      {
        file: "src/cli/negative.ts",
        text: 'import {resolveTimeoutMs} from "./unrelated.js"; resolveTimeoutMs("unrelated.api", 4);',
      },
    ]);
    expect(
      entries.map(({ surface, key, unit, fallback }) => [surface, key, unit, fallback]),
    ).toEqual([
      ["android", "gatewayRead", "ms", 20_000],
      ["config", "plugins.entries.search.config.requestTimeoutSeconds", "s", 3],
      ["env", "OPENCLAW_HEALTH_TIMEOUT", "s", 5],
      ["env", "OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS", "s", "set by caller or enclosing policy"],
      ["environment operation", "build.linux.stage-env", "ms", 300_000],
      ["environment operation", "build.linux.stage-runtime", "ms", 300_000],
      ["environment operation", "install.stop", "s", 6],
      ["flag", "probe --timeout", "ms", "operation: gateway.probe"],
      ["ios", "share.http", "s", 2.5],
      ["ios", "share.wait", "ms", "set by caller or enclosing policy"],
      ["macos", "macos.discovery.serve", "s", 2.4],
      ["omarchy", "bridge.call", "ms", 4000],
      ["omarchy", "bridge.legacy", "ms", 4000],
      ["operation", "gateway.probe", "ms", 2000],
      ["operation", "gateway.read", "ms", 6000],
      ["rust-native", "socket.write", "ms", 4500],
      ["ui", "ui.gateway.request", "ms", 30_000],
      ["ui", "ui.offline.navigation", "ms", 10_000],
      ["ui", "ui.probe", "ms", "retry policy (no fixed elapsed deadline)"],
      ["ui", "ui.request", "ms", 1200],
      ["wear", "watchRpc", "ms", "set by caller or enclosing policy"],
    ]);
  });
  it("keeps standalone installer defaults separate from explicit seconds and PowerShell", () => {
    const rows = buildTimeoutCatalog([
      {
        file: "scripts/install.sh",
        text: [
          'if [[ -n "${OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS:-}" ]]; then',
          '  echo "$OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS"',
          "else",
          "    installer_timeout_ms installer.probe 5000",
          "fi",
          "# installer_timeout_ms installer.probe 1000",
          "echo installer_timeout_ms installer.probe 7500",
        ].join("\n"),
      },
      { file: "scripts/install.ps1", text: "Get-InstallerTimeoutMs installer.probe $budget" },
    ]);
    expect(rows).toEqual(
      expect.arrayContaining([
        {
          surface: "environment operation",
          key: "installer.probe",
          unit: "ms",
          fallback: 5000,
          locations: ["scripts/install.sh:4"],
        },
        {
          surface: "environment operation",
          key: "installer.probe",
          unit: "ms",
          fallback: "runtime-dependent",
          locations: ["scripts/install.ps1:1"],
        },
        {
          surface: "env",
          key: "OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS",
          unit: "s",
          fallback: "set by caller or enclosing policy",
          locations: ["scripts/install.sh:1"],
        },
      ]),
    );
    expect(rows).toHaveLength(3);
  });

  it("includes schema-only settings and shipped QA suite controls but not counters or test cases", () => {
    const suite =
      'import {resolveTimeoutMs} from "../../../src/config/timeout-defaults.js"; resolveTimeoutMs("qa.fetch", 2000);';
    const entries = buildTimeoutCatalog(
      [
        { file: "extensions/qa-lab/src/suite-runtime-probe.ts", text: suite },
        {
          file: "extensions/knowledge/skills/knowledge-source-ingest/scripts/gmail-read.mjs",
          text: 'import {resolveTimeoutMs} from "./ingest-options.mjs"; resolveTimeoutMs("plugin.knowledge.gmail-cli", 900_000);',
        },
        {
          file: "extensions/qa-lab/src/suite-runtime-probe.test.ts",
          text: suite.replace("qa.fetch", "qa.test-only"),
        },
        {
          file: "scripts/entrypoint.sh",
          text: 'wait="${OPENCLAW_READY_TIMEOUT_MS:-$(timeout_ms sandbox.ready 12000)}"',
        },
        { file: "scripts/install.sh", text: 'need="${OPENCLAW_DOCKER_BUILD_REQUIRE_TIMEOUT:-1}"' },
      ],
      {
        properties: {
          tools: {
            properties: {
              readTimeoutMs: { default: 5000 },
              circuitBreakerMaxTimeouts: { default: 3 },
            },
          },
        },
      },
    );
    expect(entries.map(({ surface, key, fallback }) => [surface, key, fallback])).toEqual([
      ["config", "tools.readTimeoutMs", 5000],
      ["env", "OPENCLAW_READY_TIMEOUT_MS", "operation: sandbox.ready"],
      ["environment operation", "plugin.knowledge.gmail-cli", 900_000],
      ["environment operation", "sandbox.ready", 12000],
      ["operation", "qa.fetch", 2000],
    ]);
  });
  it("separates explicit config and schema defaults from override-only lookups and test environments", () => {
    const schema = {
      channelId: "sample",
      schema: {
        properties: {
          accounts: {
            additionalProperties: {
              properties: { readTimeoutMs: { type: "number", default: 4000 } },
            },
          },
        },
      },
    };
    const result = buildTimeoutCatalog([
      {
        file: "src/config/bundled-channel-config-metadata.generated.ts",
        text:
          "const loadPackedChannelRows = () => [[" + JSON.stringify(JSON.stringify(schema)) + "]];",
      },
      {
        file: "src/rpc/probe.ts",
        text: [
          'import {resolveTimeoutMs} from "../config/timeout-defaults.js";',
          'const waitMs = cfg.gateway.probeTimeoutMs ?? resolveTimeoutMs("gateway.probe", 1500);',
          'const overrideOnly = resolveTimeoutMs("gateway.retire", 0);',
          "const harnessOnly = process.env.OPENCLAW_TEST_HANDSHAKE_TIMEOUT_MS ?? 1;",
        ].join("\n"),
      },
    ]).map(({ surface, key, unit, fallback }) => [surface, key, unit, fallback]);
    expect(result).toEqual([
      ["config", "channels.sample.accounts.*.readTimeoutMs", "ms", 4000],
      ["config", "gateway.probeTimeoutMs", "ms", "operation: gateway.probe"],
      ["operation", "gateway.probe", "ms", 1500],
      ["operation", "gateway.retire", "ms", "sentinel: 0 (caller-defined behavior)"],
    ]);
  });
});

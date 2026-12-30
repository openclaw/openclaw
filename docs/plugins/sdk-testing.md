---
summary: "Testing utilities and patterns for OpenClaw plugins"
title: "Plugin testing"
sidebarTitle: "Testing"
read_when:
  - You are writing tests for a plugin
  - You need test utilities from the plugin SDK
  - You want to understand contract tests for bundled plugins
---

Reference for plugin test utilities, patterns, and import rules. The test
utilities work only inside the OpenClaw repository; the
[testing patterns](#testing-patterns) apply to any plugin.

<Tip>
  **Looking for test examples?** The how-to guides include worked test examples:
  [Channel plugin tests](/plugins/sdk-channel-plugins#step-6-test) and
  [Provider plugin tests](/plugins/sdk-provider-plugins#step-6-test).
</Tip>

## Memory provider contracts

Copy the [standalone search assertion](https://github.com/openclaw/openclaw/blob/main/src/plugin-sdk/test-helpers/memory-provider-contract.ts) into your test suite. It uses Node assertions and the published `MemoryPluginCapability` type. Seed an isolated store with records whose expected references and order you know. Include a match below your score threshold and at least two above it. When your ranking can put a low-scoring record first, include that case.

```typescript
import { assertMemorySearchContract } from "./memory-provider-contract.js";

await assertMemorySearchContract(provider, {
  query: "orchid deployment",
  minScore: 0.6,
  expected: [deploymentReference, rollbackReference],
});
```

For plugins with native write tools, also test a caller who can save but cannot read. If your plugin supports corrections, check that a verified revision replaces the original across a fresh session and that a stale revision leaves the current record intact. See [Knowledge's write-only prompt tests](https://github.com/openclaw/openclaw/blob/main/extensions/knowledge/src/memory-prompt.test.ts) and [correction tests](https://github.com/openclaw/openclaw/blob/main/extensions/knowledge/src/lifecycle.test.ts).

## Test utilities

These subpaths are for OpenClaw's own bundled plugin tests. They are not
published package exports, and they may import Vitest or other repo-only test
dependencies.

```typescript
import { AUTH_PROFILE_RUNTIME_CONTRACT } from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { expectChannelInboundContextContract } from "openclaw/plugin-sdk/channel-contract-testing";
import {
  shouldAckReaction,
  removeAckReactionAfterReply,
} from "openclaw/plugin-sdk/channel-feedback";
import { createStartAccountContext } from "openclaw/plugin-sdk/channel-test-helpers";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { describePluginRegistrationContract } from "openclaw/plugin-sdk/plugin-test-contracts";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { getProviderHttpMocks } from "openclaw/plugin-sdk/provider-http-test-mocks";
import { describeOpenAIProviderRuntimeContract } from "openclaw/plugin-sdk/provider-test-contracts";
import { withEnv, withFetchPreconnect, withServer } from "openclaw/plugin-sdk/test-env";
import {
  bundledPluginRoot,
  createCliRuntimeCapture,
  runDirectImportSmoke,
  typedCases,
} from "openclaw/plugin-sdk/test-fixtures";
import { isLiveTestEnabled } from "openclaw/plugin-sdk/test-live";
import { createRequestCaptureJsonFetch } from "openclaw/plugin-sdk/test-media-understanding";
import { mockNodeBuiltinModule } from "openclaw/plugin-sdk/test-node-mocks";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
```

- After closing plugin runtime handles, call `resetPluginRuntimeStateForTest()` and await `waitForPluginCacheRetirement(true)` from `plugin-test-runtime`. Check that its `failures` array is empty before deleting fixture files or restoring the environment.
- Await `listChannelIngressQueueAccountIdsForTests` from `channel-ingress-test-runtime` or `plugin-state-test-runtime`, and finish database cleanup before removing a fixture's state directory.
- For direct worker fixtures, pair `resolveRuntimeWorkerUrl` from `process-runtime` with `resolveRuntimeWorkerThreadExecArgv` from `test-env`.
- For compiled subprocesses, import `compiled-subprocess-testing`; see [test fixtures](https://github.com/openclaw/openclaw/blob/main/contributing/help/testing/fixtures.md).
- Use `reply-payload-testing` for reply payload construction and delivery settlement.

### Available exports

Each subpath below is under `openclaw/plugin-sdk/`.

| Export                                                                    | Subpath                                         | Purpose                                                                                                |
| ------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `createTestPluginApi`                                                     | `plugin-test-api`                               | Build a minimal plugin API mock for direct registration unit tests                                     |
| `AUTH_PROFILE_RUNTIME_CONTRACT`                                           | `agent-runtime-test-contracts`                  | Shared auth-profile contract fixture for native agent runtime adapters                                 |
| `DELIVERY_NO_REPLY_RUNTIME_CONTRACT`                                      | `agent-runtime-test-contracts`                  | Shared delivery suppression contract fixture for native agent runtime adapters                         |
| `OUTCOME_FALLBACK_RUNTIME_CONTRACT`                                       | `agent-runtime-test-contracts`                  | Shared fallback-classification contract fixture for native agent runtime adapters                      |
| `createParameterFreeTool`                                                 | `agent-runtime-test-contracts`                  | Build dynamic-tool schema fixtures for native runtime contract tests                                   |
| `expectChannelInboundContextContract`                                     | `channel-contract-testing`                      | Assert channel inbound context shape                                                                   |
| `installChannelOutboundPayloadContractSuite`                              | `channel-contract-testing`                      | Install channel outbound payload contract cases                                                        |
| `createStartAccountContext`                                               | `channel-test-helpers`                          | Build channel account lifecycle contexts                                                               |
| `installChannelActionsContractSuite`                                      | `channel-test-helpers`                          | Install generic channel message-action contract cases                                                  |
| `installChannelSetupContractSuite`                                        | `channel-test-helpers`                          | Install generic channel setup contract cases                                                           |
| `installChannelStatusContractSuite`                                       | `channel-test-helpers`                          | Install generic channel status contract cases                                                          |
| `expectDirectoryIds`                                                      | `channel-test-helpers`                          | Assert channel directory ids from a directory-list function                                            |
| `formatEnvelopeTimestamp`                                                 | `channel-test-helpers`                          | Format envelope timestamps consistently                                                                |
| `expectPairingReplyText`                                                  | `channel-test-helpers`                          | Assert channel pairing reply text and extract its code                                                 |
| `describePluginRegistrationContract`                                      | `plugin-test-contracts`                         | Install plugin registration contract checks                                                            |
| `registerSingleProviderPlugin`                                            | `plugin-test-runtime`                           | Register one provider plugin in loader smoke tests                                                     |
| `registerProviderPlugin`                                                  | `plugin-test-runtime`                           | Capture all provider kinds from one plugin                                                             |
| `registerProviderPlugins`                                                 | `plugin-test-runtime`                           | Capture provider registrations across multiple plugins                                                 |
| `requireRegisteredProvider`                                               | `plugin-test-runtime`                           | Assert that a provider collection contains an id                                                       |
| `createRuntimeEnv`                                                        | `plugin-test-runtime`                           | Build a mocked CLI/plugin runtime environment                                                          |
| `createPluginRuntimeMock`                                                 | `plugin-test-runtime`                           | Build a mocked plugin runtime surface                                                                  |
| `createPluginSetupWizardStatus`                                           | `plugin-test-runtime`                           | Build setup status helpers for channel plugins                                                         |
| `createTestWizardPrompter`                                                | `plugin-test-runtime`                           | Build a mocked setup wizard prompter                                                                   |
| `runInHarnessToolAuthorityForTest`                                        | `plugin-test-runtime`                           | Run a harness attempt inside its admitted turn and core tool-authority boundary                        |
| `withAdmittedSessionTurnForTest`                                          | `plugin-test-runtime`                           | Admit a session turn through the real session controller                                               |
| `runProviderCatalog`                                                      | `plugin-test-runtime`                           | Execute a provider catalog hook with test dependencies                                                 |
| `resolveProviderModelPickerEntries`                                       | `plugin-test-runtime`                           | Resolve provider model-picker entries in contract tests                                                |
| `buildProviderPluginMethodChoice`                                         | `plugin-test-runtime`                           | Build provider wizard choice ids for assertions                                                        |
| `describeOpenAIProviderRuntimeContract`                                   | `provider-test-contracts`                       | Install provider-family runtime contract checks                                                        |
| `expectPassthroughReplayPolicy`                                           | `provider-test-contracts`                       | Assert provider replay policies pass through provider-owned tools and metadata                         |
| `runRealtimeSttLiveTest`                                                  | `provider-test-contracts`                       | Run a live realtime STT provider test with shared audio fixtures                                       |
| `normalizeTranscriptForMatch`                                             | `provider-test-contracts`                       | Normalize live transcript output before fuzzy assertions                                               |
| `expectExplicitVideoGenerationCapabilities`                               | `provider-test-contracts`                       | Assert video providers declare explicit generation mode capabilities                                   |
| `expectExplicitMusicGenerationCapabilities`                               | `provider-test-contracts`                       | Assert music providers declare explicit generation/edit capabilities                                   |
| `mockSuccessfulDashscopeVideoTask`                                        | `provider-test-contracts`                       | Install a successful DashScope-compatible video task response                                          |
| `getProviderHttpMocks`                                                    | `provider-http-test-mocks`                      | Access opt-in provider HTTP/auth Vitest mocks                                                          |
| `installProviderHttpMockCleanup`                                          | `provider-http-test-mocks`                      | Reset provider HTTP/auth mocks after each test                                                         |
| `createOpenClawTestState` / `withOpenClawTestState` / `OpenClawTestState` | `test-state`                                    | Create and clean up isolated OpenClaw state, config, workspace, environment, and auth-profile fixtures |
| `shouldAckReaction`                                                       | `channel-feedback`                              | Check whether a channel should add an ack reaction                                                     |
| `removeAckReactionAfterReply`                                             | `channel-feedback`                              | Remove ack reaction after reply delivery                                                               |
| `createTestRegistry`                                                      | `plugin-test-runtime` or `channel-test-helpers` | Build a channel plugin registry fixture                                                                |
| `createEmptyPluginRegistry`                                               | `plugin-test-runtime` or `channel-test-helpers` | Build an empty plugin registry fixture                                                                 |
| `createPluginMetadataSnapshotFixture`                                     | `plugin-test-runtime`                           | Build a complete metadata snapshot with aligned manifest and installed-plugin views                    |
| `setActivePluginRegistry`                                                 | `plugin-test-runtime` or `channel-test-helpers` | Install a registry fixture for plugin runtime tests                                                    |
| `clearActivePluginRegistry`                                               | `plugin-test-runtime`                           | Clear the active registry fixture and wait for retired registries to finish cleanup                    |
| `waitForPluginRegistryRetirement`                                         | `plugin-test-runtime`                           | Observe cleanup already started for a replaced registry without clearing the active fixture            |
| `createRequestCaptureJsonFetch`                                           | `test-media-understanding`                      | Capture JSON fetch requests in media helper tests                                                      |
| `isLiveTestEnabled`                                                       | `test-live`                                     | Gate opt-in live provider tests                                                                        |
| `collectProviderApiKeys`                                                  | `test-live-auth`                                | Discover credentials for live provider tests                                                           |
| `parseProviderModelMap`                                                   | `test-media-generation`                         | Parse music/video live-test model overrides                                                            |
| `withServer`                                                              | `test-env`                                      | Run tests against a disposable local HTTP server                                                       |
| `createMockIncomingRequest`                                               | `test-env`                                      | Build a minimal incoming HTTP request object                                                           |
| `withFetchPreconnect`                                                     | `test-env`                                      | Run fetch tests with preconnect hooks installed                                                        |
| `withEnv` / `withEnvAsync`                                                | `test-env`                                      | Temporarily patch environment variables                                                                |
| `createTempHomeEnv` / `withTempHome` / `withTempDir`                      | `test-env`                                      | Create isolated filesystem test fixtures                                                               |
| `createStagedInputOwnershipFixture`                                       | `test-env`                                      | Create owner-staged attachment files and unowned lookalikes                                            |
| `createMockServerResponse`                                                | `test-env`                                      | Create a minimal HTTP server response mock                                                             |
| `createProviderUsageFetch`                                                | `test-env`                                      | Build provider usage fetch fixtures                                                                    |
| `useFrozenTime` / `useRealTime`                                           | `test-env`                                      | Freeze and restore timers for time-sensitive tests                                                     |
| `createCliRuntimeCapture`                                                 | `test-fixtures`                                 | Capture CLI runtime output in tests                                                                    |
| `findSourceImportBackedges`                                               | `test-fixtures`                                 | Asynchronously inspect repository-source static import closures for forbidden dependencies             |
| `runDirectImportSmoke`                                                    | `test-fixtures`                                 | Run a plugin public-surface import in an isolated Node process                                         |
| `importFreshModule`                                                       | `test-fixtures`                                 | Import an ESM module with a fresh query token to bypass module cache                                   |
| `bundledPluginRoot` / `bundledPluginFile`                                 | `test-fixtures`                                 | Resolve bundled plugin source or dist fixture paths                                                    |
| `mockNodeBuiltinModule`                                                   | `test-node-mocks`                               | Install narrow Node builtin Vitest mocks                                                               |
| `createSandboxTestContext`                                                | `test-fixtures`                                 | Build sandbox test contexts                                                                            |
| `writeSkill`                                                              | `test-fixtures`                                 | Write skill fixtures                                                                                   |
| `makeAgentAssistantMessage`                                               | `test-fixtures`                                 | Build agent transcript message fixtures                                                                |
| `peekSystemEvents` / `resetSystemEventsForTest`                           | `test-fixtures`                                 | Inspect and reset system event fixtures                                                                |
| `sanitizeTerminalText`                                                    | `test-fixtures`                                 | Sanitize terminal output for assertions                                                                |
| `countLines` / `hasBalancedFences`                                        | `test-fixtures`                                 | Assert chunking output shape                                                                           |
| `typedCases`                                                              | `test-fixtures`                                 | Preserve literal types for table-driven tests                                                          |

`createZeroUsageFixture()` from `test-fixtures` returns fresh zero-usage and cost
objects.

For channel account-policy tests, `createAccountPolicyInheritanceCases()` from
`channel-test-helpers` returns four inheritance cases with omitted fields
preserved. Use it with `validateTestChannelConfig(channelId, channelConfig)`,
which validates channel config through the host.

### Types

Focused testing subpaths also re-export types useful in test files:

```typescript
import type {
  ChannelAccountSnapshot,
  ChannelGatewayContext,
} from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { MockFn, PluginRuntime, RuntimeEnv } from "openclaw/plugin-sdk/plugin-test-runtime";
```

## Testing target resolution

Test the channel's resolver directly. Cover missing and whitespace-only targets,
failed normalization, and explicit versus implicit resolution with the channel's
allowlist policy. Assert the returned target or error.

## Testing patterns

### Testing registration contracts

Unit tests that pass a hand-written `api` mock to `register(api)` do not
exercise OpenClaw's loader checks. Add at least one loader-backed smoke test for
each registration surface your plugin depends on, especially hooks and exclusive
capabilities such as memory.

The real loader rejects a plugin with missing metadata or a capability it does
not own. For example, `api.registerHook(...)` requires a hook name, and
`api.registerMemoryCapability(...)` requires the plugin manifest or exported
entry to declare `kind: "memory"`.

### Testing runtime config access

Prefer the shared plugin runtime mock from
`openclaw/plugin-sdk/plugin-test-runtime`.

### Unit testing a channel plugin

```typescript
import { describe, it, expect, vi } from "vitest";

describe("my-channel plugin", () => {
  it("should resolve account from config", () => {
    const cfg = {
      channels: {
        "my-channel": {
          token: "test-token",
          allowFrom: ["user1"],
        },
      },
    };

    const account = myPlugin.setup.resolveAccount(cfg, undefined);
    expect(account.token).toBe("test-token");
  });

  it("should inspect account without materializing secrets", () => {
    const cfg = {
      channels: {
        "my-channel": { token: "test-token" },
      },
    };

    const inspection = myPlugin.setup.inspectAccount(cfg, undefined);
    expect(inspection.configured).toBe(true);
    expect(inspection.tokenStatus).toBe("available");
    // No token value exposed
    expect(inspection).not.toHaveProperty("token");
  });
});
```

### Unit testing a provider plugin

For bundled catalog tests that resolve provider endpoint capabilities, call
`useProviderCatalogMetadata(new URL(".", import.meta.url))` from
`openclaw/plugin-sdk/plugin-test-runtime` at file or suite scope. Pass additional
manifest roots when a case uses another provider's endpoints, for example
`useProviderCatalogMetadata(new URL(".", import.meta.url), new URL("../google/", import.meta.url))`.
Assert the endpoint class in route-specific cases, so missing metadata does not go
unnoticed.

```typescript
import { describe, it, expect } from "vitest";

describe("my-provider plugin", () => {
  it("should resolve dynamic models", () => {
    const model = myProvider.resolveDynamicModel({
      modelId: "custom-model-v2",
      // ... context
    });

    expect(model.id).toBe("custom-model-v2");
    expect(model.provider).toBe("my-provider");
    expect(model.api).toBe("openai-completions");
  });

  it("should return catalog when API key is available", async () => {
    const result = await myProvider.catalog.run({
      resolveProviderApiKey: () => ({ apiKey: "test-key" }),
      // ... context
    });

    expect(result?.provider?.models).toHaveLength(2);
  });
});
```

### Mocking the plugin runtime

For code that uses `createPluginRuntimeStore`, mock the runtime in tests:

```typescript
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";

const store = createPluginRuntimeStore<PluginRuntime>({
  pluginId: "test-plugin",
  errorMessage: "test runtime not set",
});

// In test setup
const mockRuntime = {
  agent: {
    resolveAgentDir: vi.fn().mockReturnValue("/tmp/agent"),
    // ... other mocks
  },
  config: {
    current: vi.fn(() => ({}) as const),
    mutateConfigFile: vi.fn(),
    replaceConfigFile: vi.fn(),
  },
  // ... other namespaces
} as unknown as PluginRuntime;

store.setRuntime(mockRuntime);

// After tests
store.clearRuntime();
```

### Testing with per-instance stubs

Prefer per-instance stubs over prototype mutation:

```typescript
// Preferred: per-instance stub
const client = new MyChannelClient();
client.sendMessage = vi.fn().mockResolvedValue({ id: "msg-1" });

// Avoid: prototype mutation
// MyChannelClient.prototype.sendMessage = vi.fn();
```

## Contract tests (in-repo plugins)

Bundled plugins have contract tests that check which plugins register which
providers, and that registrations have the correct shape:

```bash
pnpm test src/plugins/contracts/
```

### Running scoped tests

For a specific plugin:

```bash
pnpm test <bundled-plugin-root>/my-channel/
```

## Lint enforcement (in-repo plugins)

Run these import checks locally before you push:

| Command                                                        | Enforces                                                                                     |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `pnpm run lint:plugins:no-monolithic-plugin-sdk-entry-imports` | Bundled plugins cannot import the monolithic `openclaw/plugin-sdk` root barrel.              |
| `pnpm run lint:plugins:no-extension-src-imports`               | Production extension files cannot import the repo `src/**` tree directly (`../../src/...`).  |
| `pnpm run lint:plugins:no-extension-test-core-imports`         | Extension test files cannot import removed SDK test aliases or other core-only test helpers. |

External plugins are not subject to these rules, but following the same patterns
is recommended.

## Test configuration

OpenClaw uses Vitest 5. For plugin tests:

```bash
# Run all tests
pnpm test

# Run specific plugin tests
pnpm test <bundled-plugin-root>/my-channel/src/channel.test.ts

# Run with a specific test name filter
pnpm test <bundled-plugin-root>/my-channel/ -t "resolves account"

# Run with coverage
pnpm test:coverage
```

If local runs cause memory pressure:

```bash
OPENCLAW_VITEST_MAX_WORKERS=1 pnpm test
```

## Related

- [SDK Overview](/plugins/sdk-overview) -- import conventions
- [SDK Channel Plugins](/plugins/sdk-channel-plugins) -- channel plugin interface
- [SDK Provider Plugins](/plugins/sdk-provider-plugins) -- provider plugin hooks
- [Building Plugins](/plugins/building-plugins) -- getting started guide

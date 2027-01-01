import { expect, it } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  agentHarnessBuildsOpenClawTools,
  agentHarnessExposesOpenClawTools,
  resolveDispatchToolAuthProfileStore,
} from "./tool-surface.js";

const FULL_STORE: AuthProfileStore = {
  version: 1,
  profiles: {
    "xai:oauth": {
      type: "oauth",
      provider: "xai",
      access: "synthetic-token",
      refresh: "synthetic-refresh",
      expires: 4_102_444_800_000,
    },
  },
};

it.each([
  { harness: "openclaw", builds: false, exposes: true },
  { harness: "codex", builds: true, exposes: true },
  { harness: "copilot", builds: true, exposes: true },
  { harness: "custom", builds: false, exposes: false },
])("identifies the $harness tool surface", ({ harness, builds, exposes }) => {
  expect(agentHarnessBuildsOpenClawTools(harness)).toBe(builds);
  expect(agentHarnessExposesOpenClawTools(harness)).toBe(exposes);
});

it.each([
  { harnessId: "acp-antigravity", pluginHarnessOwnsTransport: true, expected: FULL_STORE },
  { harnessId: "claude-cli", pluginHarnessOwnsTransport: true, expected: FULL_STORE },
  { harnessId: "codex", pluginHarnessOwnsTransport: true, expected: FULL_STORE },
  { harnessId: "copilot", pluginHarnessOwnsTransport: true, expected: FULL_STORE },
  { harnessId: "openclaw", pluginHarnessOwnsTransport: false, expected: undefined },
  { harnessId: "openclaw", pluginHarnessOwnsTransport: true, expected: undefined },
  { harnessId: "custom-embedded", pluginHarnessOwnsTransport: false, expected: undefined },
])(
  "resolves dispatch toolAuthProfileStore for $harnessId (ownsTransport=$pluginHarnessOwnsTransport)",
  ({ harnessId, pluginHarnessOwnsTransport, expected }) => {
    expect(
      resolveDispatchToolAuthProfileStore({
        harnessId,
        pluginHarnessOwnsTransport,
        attemptAuthProfileStore: FULL_STORE,
      }),
    ).toBe(expected);
  },
);

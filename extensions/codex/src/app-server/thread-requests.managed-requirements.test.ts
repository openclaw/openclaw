import { describe, expect, it, vi } from "vitest";
import { assertCodexManagedConfigDoesNotPinDeniedSettings } from "./config-layer-policy.js";
import {
  assertCodexManagedRequirementsDoNotOverrideToolPolicy,
  CODEX_RING_ZERO_RESTRICTED_FEATURES,
  readCodexManagedRequirementsFingerprint,
} from "./thread-requests.js";

const managedRequirements = {
  hooks: {
    PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "managed-hook" }] }],
  },
  featureRequirements: { hooks: true },
};

describe("configured app-server managed requirements", () => {
  it("admits managed hooks for an interactive plugin-policy turn", async () => {
    const request = vi.fn(async () => ({ requirements: managedRequirements }));

    await expect(
      assertCodexManagedRequirementsDoNotOverrideToolPolicy({ request } as never, {
        restrictedToolSurface: true,
        allowConfiguredManagedHooks: true,
      }),
    ).resolves.toEqual({ enableManagedHooks: true });
  });

  it("admits the exact managed requirements captured for a scheduled restricted turn", async () => {
    const request = vi.fn(async () => ({ requirements: managedRequirements }));
    const managedRequirementsFingerprint = await readCodexManagedRequirementsFingerprint({
      request,
    } as never);

    await expect(
      assertCodexManagedRequirementsDoNotOverrideToolPolicy({ request } as never, {
        restrictedToolSurface: true,
        allowedManagedRequirementsFingerprint: managedRequirementsFingerprint,
      }),
    ).resolves.toEqual({ enableManagedHooks: true });
  });

  it("fails closed when managed requirements change after scheduled authorization", async () => {
    const request = vi.fn(async () => ({ requirements: managedRequirements }));
    const allowedManagedRequirementsFingerprint = await readCodexManagedRequirementsFingerprint({
      request: vi.fn(async () => ({ requirements: { hooks: {} } })),
    } as never);

    await expect(
      assertCodexManagedRequirementsDoNotOverrideToolPolicy({ request } as never, {
        restrictedToolSurface: true,
        allowedManagedRequirementsFingerprint,
      }),
    ).rejects.toThrow("managed requirements changed");
  });

  it("keeps an explicit managed disable above the attested hook inventory", async () => {
    const request = vi.fn(async () => ({
      requirements: { ...managedRequirements, featureRequirements: { hooks: false } },
    }));
    await expect(
      assertCodexManagedRequirementsDoNotOverrideToolPolicy({ request } as never, {
        restrictedToolSurface: true,
        allowConfiguredManagedHooks: true,
        privateManagedHooksPresent: true,
      }),
    ).resolves.toEqual({ enableManagedHooks: false });
  });

  it("rejects managed web search modes that exclude disabled when web_search is denied", async () => {
    const rejectRequest = vi.fn(async () => ({
      requirements: { allowedWebSearchModes: ["cached", "live"] },
    }));
    await expect(
      assertCodexManagedRequirementsDoNotOverrideToolPolicy({ request: rejectRequest } as never, {
        restrictedToolSurface: false,
        denyWebSearch: true,
      }),
    ).rejects.toThrow(
      'Codex tool policy cannot override required web_search modes: managed requirements set allowedWebSearchModes without "disabled". Ask your administrator to allow "disabled", or remove web_search from this agent\'s tools.deny; no turn was started.',
    );

    await expect(
      assertCodexManagedRequirementsDoNotOverrideToolPolicy({ request: rejectRequest } as never, {
        restrictedToolSurface: true,
      }),
    ).rejects.toThrow(
      'Codex tool policy cannot override required web_search modes: managed requirements set allowedWebSearchModes without "disabled". Ask your administrator to allow "disabled", or select an agent tool policy that allows web_search; no turn was started.',
    );

    await expect(
      assertCodexManagedRequirementsDoNotOverrideToolPolicy({ request: rejectRequest } as never, {
        restrictedToolSurface: true,
        denyWebSearch: true,
      }),
    ).rejects.toThrow(
      "or select an agent tool policy that allows web_search and remove web_search from this agent's tools.deny; no turn was started.",
    );

    const allowRequest = vi.fn(async () => ({
      requirements: { allowedWebSearchModes: ["disabled", "cached"] },
    }));
    await expect(
      assertCodexManagedRequirementsDoNotOverrideToolPolicy({ request: allowRequest } as never, {
        restrictedToolSurface: false,
        denyWebSearch: true,
      }),
    ).resolves.toEqual({ enableManagedHooks: false });
  });

  // A leaf's delegation deny comes from the depth cap, so tools.deny has nothing to remove.
  it.each([
    { restrictedToolSurface: false, surfaceStep: "" },
    {
      restrictedToolSurface: true,
      surfaceStep: "select an agent tool policy that allows this feature and ",
    },
  ])(
    "names the depth cap when managed requirements pin delegation on for a leaf (%j)",
    async ({ restrictedToolSurface, surfaceStep }) => {
      const request = vi.fn(async () => ({
        requirements: { featureRequirements: { multi_agent: true } },
      }));
      await expect(
        assertCodexManagedRequirementsDoNotOverrideToolPolicy({ request } as never, {
          restrictedToolSurface,
          additionalDeniedFeatures: ["multi_agent", "multi_agent_v2"],
          depthLimitedFeatures: ["multi_agent", "multi_agent_v2"],
        }),
      ).rejects.toThrow(
        `Ask your administrator to allow disabling features.multi_agent, or ${surfaceStep}raise agents.defaults.subagents.maxSpawnDepth so this subagent is below the nesting limit; no turn was started.`,
      );
    },
  );
});

describe("legacy managed config conflicts on a restricted tool surface", () => {
  const origin = {
    name: { type: "legacyManagedConfigTomlFromFile", file: "/etc/codex/managed_config.toml" },
    version: "sha256:x",
  };
  const restricted = { restrictedSurfaceFeatures: CODEX_RING_ZERO_RESTRICTED_FEATURES };

  // Raising the depth cap or removing the deny alone leaves the surface denying the capability.
  it.each([
    {
      config: {
        config: { features: { multi_agent: true } },
        origins: { "features.multi_agent": origin },
      },
      options: { deniedFeatures: ["multi_agent"], depthLimitedFeatures: ["multi_agent"] },
      recovery:
        "select an agent tool policy that allows this feature and raise agents.defaults.subagents.maxSpawnDepth so this subagent is below the nesting limit",
    },
    {
      config: { config: { web_search: "cached" }, origins: { web_search: origin } },
      options: { deniedFeatures: [], webSearchDenied: true },
      recovery:
        "select an agent tool policy that allows web_search and remove web_search from this agent's tools.deny",
    },
  ])("names every change the turn needs ($recovery)", ({ config, options, recovery }) => {
    expect(() =>
      assertCodexManagedConfigDoesNotPinDeniedSettings({ ...config, layers: [] } as never, {
        ...options,
        ...restricted,
      }),
    ).toThrow(`, or ${recovery}; no turn was started.`);
  });
});

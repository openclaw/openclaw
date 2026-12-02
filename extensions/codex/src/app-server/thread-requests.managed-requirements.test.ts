import { describe, expect, it, vi } from "vitest";
import {
  assertCodexManagedRequirementsDoNotOverrideToolPolicy,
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
});

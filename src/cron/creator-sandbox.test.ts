import { beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveCronCreatorSandbox } from "./creator-sandbox.js";

const { configuredOwner, linkedProfile, profileSandbox } = vi.hoisted(() => ({
  configuredOwner: vi.fn<() => boolean>(),
  linkedProfile: vi.fn<() => Promise<string | undefined>>(),
  profileSandbox: vi.fn<() => "required" | undefined>(),
}));
vi.mock("../auto-reply/command-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auto-reply/command-auth.js")>()),
  isConfiguredCommandOwner: configuredOwner,
}));
vi.mock("../state/user-channel-identity-operations.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/user-channel-identity-operations.js")>()),
  readCanonicalUserChannelIdentityProfileId: linkedProfile,
}));
vi.mock("../gateway/operator-role-policy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/operator-role-policy.js")>()),
  resolveCreatorSandbox: profileSandbox,
}));

const cfg: OpenClawConfig = {
  gateway: {
    roles: {
      default: "guest",
      definitions: {
        guest: { sandbox: "required", agents: [], scopes: [], sessions: { others: "none" } },
      },
    },
  },
};
const job = {
  createdActor: { type: "human", source: "channel", id: "native-sender" },
  toolsAllowProvenance: {
    version: 1,
    source: "authenticated-requester",
    channelRequester: {
      version: 1,
      channel: "telegram",
      accountId: "default",
      senderId: "native-sender",
    },
  },
} as const;

beforeEach(() => {
  configuredOwner.mockReset().mockReturnValue(false);
  linkedProfile.mockReset().mockResolvedValue(undefined);
  profileSandbox.mockReset().mockReturnValue(undefined);
});

it("falls back to the current default role for an unlinked channel creator", async () => {
  await expect(resolveCronCreatorSandbox(cfg, job)).resolves.toBe("required");
  expect(profileSandbox).not.toHaveBeenCalled();
});

it("updates the role from the current channel link without rewriting the creator", async () => {
  linkedProfile.mockResolvedValueOnce("linked-profile");
  await expect(resolveCronCreatorSandbox(cfg, job)).resolves.toBeUndefined();
  expect(profileSandbox).toHaveBeenCalledWith(cfg, {
    actor: { type: "human", source: "profile", id: "linked-profile" },
  });
  expect(job.createdActor.id).toBe("native-sender");
  await expect(resolveCronCreatorSandbox(cfg, job)).resolves.toBe("required");
});

it("uses configured owner policy before a channel profile lookup", async () => {
  configuredOwner.mockReturnValue(true);
  await expect(resolveCronCreatorSandbox(cfg, job)).resolves.toBeUndefined();
  expect(linkedProfile).not.toHaveBeenCalled();
});

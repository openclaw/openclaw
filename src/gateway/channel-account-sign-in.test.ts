import { afterEach, expect, it, vi } from "vitest";
import {
  type ChannelAccountReadiness,
  resolveChannelAccountReadiness,
} from "../channels/account-readiness.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import {
  clearActiveCredentialDegradedOwner,
  setActiveCredentialDegradedOwner,
} from "../secrets/runtime-degraded-state.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import { registerChannelAccountReadiness } from "./channel-account-readiness.js";
import { readChannelAccountSignIn } from "./channel-account-sign-in.js";

let unpublish = () => {};

afterEach(() => {
  setActivePluginRegistry(createTestRegistry());
  unpublish();
  clearActiveCredentialDegradedOwner("account", "chat:default");
});

type Config = NonNullable<Parameters<typeof createChannelTestPluginBase>[0]["config"]>;
const cfg = { channels: { chat: { enabled: true } } };

function load(config: Config = {}) {
  const plugin = {
    ...createChannelTestPluginBase({ id: "chat", config }),
    gateway: { startAccount: async () => {} },
  };
  setActivePluginRegistry(createTestRegistry([{ pluginId: "chat", plugin, source: "test" }]));
  return plugin;
}
const publish = (readiness?: ChannelAccountReadiness, linked?: boolean) => {
  unpublish();
  unpublish = registerChannelAccountReadiness({
    read: () => readiness && { cfg, readiness, linked },
  });
};
const signIn = (config = cfg) => readChannelAccountSignIn(config, "chat", "default");

const unreadable = {
  credentialDiagnostics: [
    { code: "CREDENTIAL_FILE_UNAVAILABLE", path: "channels.chat.tokenFile", reason: "EACCES" },
  ],
};

it.each<[string, Config, string]>([
  ["ready", {}, "available"],
  ["disabled", { isEnabled: () => false }, "unavailable"],
  ["not configured", { isConfigured: () => false }, "unavailable"],
  [
    "configured with an unreadable credential",
    { isConfigured: () => true, resolveAccount: () => unreadable },
    "unknown",
  ],
  [
    "unconfigured only because its credential is unreadable",
    { isConfigured: () => false, resolveAccount: () => unreadable },
    "unknown",
  ],
  [
    "unconfigured only because its secret is unresolved",
    {
      isConfigured: () => false,
      resolveAccount: () => ({ tokenStatus: "configured_unavailable" }),
    },
    "unknown",
  ],
  ["logged out", { isLinked: () => "not-linked" }, "logged-out"],
  [
    "described as logged out",
    { describeAccount: () => ({ accountId: "default", linked: false }) },
    "logged-out",
  ],
  ["link state unknown", { isLinked: () => "unknown" }, "unknown"],
])("reads the start decision for a linked chat account: %s", async (_name, config, expected) => {
  const plugin = load(config);
  const account: unknown = plugin.config.resolveAccount(cfg, "default");
  publish(await resolveChannelAccountReadiness({ plugin, account, cfg }));
  const resolveAccount = vi.spyOn(plugin.config, "resolveAccount");
  expect(signIn()).toBe(expected);
  expect(resolveAccount).not.toHaveBeenCalled();
});

it("never treats a missing or outdated decision as the end of a sign-in", () => {
  expect(signIn()).toBe("unknown");
  load();
  expect(signIn()).toBe("unknown");
  publish();
  expect(signIn()).toBe("unknown");
  publish({ state: "unconfigured", credentialUnresolved: false });
  expect(signIn()).toBe("unavailable");
  expect(signIn({ channels: { chat: { enabled: true, token: "new" } } } as never)).toBe("unknown");
  publish({ state: "ready", linked: true }, false);
  expect(signIn()).toBe("logged-out");
  publish({ state: "ready", linked: true });
  setActiveCredentialDegradedOwner({
    ownerKind: "account",
    ownerId: "chat:default",
    state: "unavailable",
    paths: ["channels.chat.token"],
    refKeys: [],
    reason: "unavailable",
  });
  expect(signIn()).toBe("unknown");
  load({ listAccountIds: () => [] });
  expect(signIn()).toBe("unavailable");
});

it("does not decide from another Gateway's account, and forgets a closed Gateway", () => {
  load();
  publish({ state: "unconfigured", credentialUnresolved: false });
  let closed = false;
  const dispose = registerChannelAccountReadiness({
    isClosed: () => closed,
    read: () => ({ cfg, readiness: { state: "ready", linked: undefined } }),
  });
  try {
    expect(signIn()).toBe("unknown");
    closed = true;
    expect(signIn()).toBe("unavailable");
  } finally {
    dispose();
  }
});

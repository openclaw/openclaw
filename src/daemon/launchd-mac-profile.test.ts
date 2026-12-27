await vi.hoisted(() => import("./launchd-ancestry.test-support.js"));
import "./launchd-fs.mocks.test-support.js";
import { expect, it, vi } from "vitest";
import {
  ENV,
  installLaunchAgent,
  setLaunchAgentPlist,
  setRemovalLaunchAgent,
} from "./launchd-ancestry.test-support.js";
import {
  defaultLaunchAgentFixture,
  defaultProgramArguments,
  launchAgentControlFixture,
} from "./launchd-install.test-support.js";
import { decodeLaunchdPlistMetadata } from "./launchd-plist.js";
import { resolveLaunchAgentPlistPath } from "./launchd-service-files.js";
import { launchdTestState as state } from "./launchd-state.test-support.js";
import { uninstallLaunchAgent } from "./launchd.js";
import { withGatewayServiceUpdateAuthority } from "./service-update-authority.js";

const MAC_ENV = { ...ENV, OPENCLAW_PROFILE: "mac" };
const MAC_PLIST = resolveLaunchAgentPlistPath(MAC_ENV);
const SERVICE_ENV = {
  OPENCLAW_SERVICE_MARKER: "openclaw",
  OPENCLAW_SERVICE_KIND: "gateway",
  OPENCLAW_PROFILE: "mac",
};
const install = (env = MAC_ENV) =>
  installLaunchAgent(defaultLaunchAgentFixture(env, { environment: SERVICE_ENV }));

const setAppLoginItem = () =>
  setLaunchAgentPlist(
    MAC_ENV,
    "ai.openclaw.mac",
    ["/Applications/OpenClaw.app/Contents/MacOS/OpenClaw"],
    { PATH: "/usr/bin:/bin" },
  );
const setUnreadable = () => {
  state.files.set(MAC_PLIST, "not a plist");
};

it.each([
  ["no service file", () => {}],
  ["the app's login item", setAppLoginItem],
  ["an unreadable service file", setUnreadable],
])("refuses a new Gateway service for the mac profile with %s", async (_name, arrange) => {
  arrange();
  const contents = state.files.get(MAC_PLIST);
  await expect(install()).rejects.toThrow(MAC_PLIST);
  expect(state.files.get(MAC_PLIST)).toBe(contents);
  expect(state.launchctlCalls).toEqual([]);
});

it("refuses a differently cased mac profile, which shares the app's file on most Macs", async () => {
  const env = { ...ENV, OPENCLAW_PROFILE: "Mac" };
  await expect(install(env)).rejects.toThrow("Launch at Login");
  expect(state.launchctlCalls).toEqual([]);
});

it("rewrites an existing Gateway service of the mac profile", async () => {
  const previousArguments = ["/previous/node", "/previous/openclaw.mjs", "gateway"];
  setLaunchAgentPlist(MAC_ENV, "ai.openclaw.mac", previousArguments, SERVICE_ENV);
  await install();
  const saved = state.files.get(MAC_PLIST)!;
  expect((await decodeLaunchdPlistMetadata(Buffer.from(saved)))?.ProgramArguments).toEqual(
    expect.arrayContaining(defaultProgramArguments),
  );
});

it("lets an update restore a missing Gateway service of the mac profile", async () => {
  await withGatewayServiceUpdateAuthority(
    () => {},
    () => install(),
    { updateOwned: true },
  );
  expect(state.files.has(MAC_PLIST)).toBe(true);
});

it("still removes an existing Gateway service of the mac profile", async () => {
  setRemovalLaunchAgent(MAC_ENV, "ai.openclaw.mac", undefined, {
    HOME: ENV.HOME!,
    ...SERVICE_ENV,
  });
  await uninstallLaunchAgent(launchAgentControlFixture(MAC_ENV));
  expect(state.files.has(MAC_PLIST)).toBe(false);
});

it("installs other profiles as before", async () => {
  const env = { ...ENV, OPENCLAW_PROFILE: "work" };
  await install(env);
  expect(state.files.has(resolveLaunchAgentPlistPath(env))).toBe(true);
});

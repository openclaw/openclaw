import path from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import {
  buildNodeJoinLink,
  fingerprint,
  parseNodeJoinLink,
} from "../../packages/openclaw-id-protocol/src/index.js";
import { buildWorld } from "../../packages/openclaw-id-protocol/src/testing/world.js";
import { expectPartialCall } from "../test-utils/expect-partial-call.js";
import { NodeDiscoveryError, OpenClawIdNodeRemovedError } from "./openclaw-id-discovery.js";
import { runNodeJoin } from "./openclaw-id-join.js";

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  refresh: vi.fn(),
  prepare: vi.fn(),
  enroll: vi.fn(),
  enrollV2: vi.fn(),
  refreshV2: vi.fn(),
  run: vi.fn(),
  install: vi.fn(),
  mismatch: vi.fn<() => Promise<string | undefined>>(async () => undefined),
  key: vi.fn(),
  stateReady: vi.fn(),
}));
// mock-isolation: join orchestration only; enrollment, runner, service and state owners have their own suites.
vi.mock("./config.js", () => ({
  loadNodeHostConfig: mocks.load,
  refreshNodeHostOpenClawIdTarget: mocks.refresh,
}));
// mock-isolation: the prepared manifest is an input here, not the behavior under test.
vi.mock("./runtime.js", () => ({ prepareNodeHostRuntime: mocks.prepare }));
// mock-isolation: the runner's connection and persistence are covered by runner.test.ts.
vi.mock("./runner.js", () => ({ runNodeHost: mocks.run }));
// mock-isolation: signed enrollment is covered against a real HTTP fixture in its own suite.
vi.mock("./openclaw-id-enrollment.js", () => ({ enrollNode: mocks.enroll }));
// mock-isolation: v2 enrollment and route refresh are covered against Discovery fixtures in openclaw-id-v2.test.ts.
vi.mock("./openclaw-id-v2-enrollment.js", () => ({
  enrollNodeV2: mocks.enrollV2,
  refreshNodeV2Route: mocks.refreshV2,
}));
// mock-isolation: never read or create a real node key from this suite.
vi.mock("./openclaw-id-transport.js", () => ({ loadNodeTunnelKey: mocks.key }));
// mock-isolation: never install a real OS service from this suite.
vi.mock("../cli/node-cli/daemon.js", () => ({
  findNodeServiceConfigMismatch: mocks.mismatch,
  runNodeDaemonInstall: mocks.install,
}));
// mock-isolation: keep the host's real OpenClaw config out of this suite.
vi.mock("../config/config.js", () => ({ captureRuntimeConfigAsyncReader: () => async () => ({}) }));
// mock-isolation: no real state database is opened.
vi.mock("./startup-state-readiness.js", () => ({ ensureNodeHostStateReady: mocks.stateReady }));
// mock-isolation: deterministic fallback display name.
vi.mock("../infra/machine-name.js", () => ({ getMachineDisplayName: async () => "machine" }));
const world = await buildWorld();
const target = {
  hostname: world.binding.body.hostname,
  pin: {
    claw_id: world.binding.body.claw_id,
    root_fp: await fingerprint(world.rootPub),
    binding_seq: 1,
  },
  evidence: { root_pub: world.rootPub, binding: world.binding },
  relayUrl: "https://relay.example/",
  discoveryUrl: "https://api.example",
};
const link = buildNodeJoinLink({
  invite_id: "12".repeat(16),
  secret: new Uint8Array(32).fill(42),
  claw_id: target.pin.claw_id,
  root_fp: target.pin.root_fp,
  hostname: target.hostname,
  relay_url: target.relayUrl,
});
const prepared = { manifest: { commands: ["system.run"], caps: ["system"] } };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.load.mockResolvedValue({
    nodeId: "fixture-node",
    gateway: { kind: "openclaw-id", openclawId: target },
    commands: ["system.run"],
  });
  mocks.prepare.mockResolvedValue(prepared);
  mocks.enroll.mockResolvedValue(target);
  mocks.run.mockResolvedValue({ connected: true });
  mocks.key.mockImplementation(() => Buffer.alloc(32, 7));
});

test("signs the actual selected surface, saves after verification, and shares preparation with first connect", async () => {
  await runNodeJoin(link, {
    displayName: "selected",
    commands: ["system.run"],
    discoveryUrl: "https://override.example/",
  });
  expect(mocks.prepare).toHaveBeenCalledWith(
    expect.objectContaining({ commands: ["system.run"], enableAgentRuns: true }),
  );
  expect(mocks.enroll).toHaveBeenCalledWith(
    expect.objectContaining({
      discoveryUrl: "https://override.example",
      previous: { target, persist: expect.any(Function) },
      description: {
        display_name: "selected",
        platform: process.platform,
        commands: ["system.run"],
        caps: ["system"],
      },
    }),
  );
  expect(mocks.run.mock.invocationCallOrder[0]).toBeGreaterThan(
    mocks.enroll.mock.invocationCallOrder[0]!,
  );
  expectPartialCall(mocks.run, {
    gatewayTarget: { kind: "openclaw-id", openclawId: target },
    preparedRuntime: prepared,
  });
  expect(mocks.install).not.toHaveBeenCalled();
});
test("--service connects once then installs the saved target with the selected commands", async () => {
  await runNodeJoin(link, { service: true, allCommands: true, shellIncludeRoots: "~/shared" });
  expect(mocks.prepare).toHaveBeenCalledWith(expect.objectContaining({ commands: undefined }));
  expect(mocks.run).toHaveBeenCalledWith(expect.objectContaining({ stopAfterFirstConnect: true }));
  expect(mocks.install).toHaveBeenCalledWith(
    expect.objectContaining({ force: true, allCommands: true, shellIncludeRoots: "~/shared" }),
  );
  expect(mocks.install.mock.invocationCallOrder[0]).toBeGreaterThan(
    mocks.run.mock.invocationCallOrder[0]!,
  );
});
test("--service stops before enrollment when the service reads another config file", async () => {
  mocks.mismatch.mockResolvedValueOnce(
    "The node service reads its config from /srv/node/openclaw.json",
  );
  await expect(runNodeJoin(link, { service: true })).rejects.toThrow("/srv/node/openclaw.json");
  expect(mocks.enroll).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
  expect(mocks.install).not.toHaveBeenCalled();
});
test.each([
  [path.delimiter, "Cannot save OPENCLAW_INCLUDE_ROOTS without changing the approved directories."],
  ["\r", "Systemd unit values cannot contain CR or LF characters."],
  ["\n", "Systemd unit values cannot contain CR or LF characters."],
])("--service rejects include roots containing %j before enrollment", async (separator, error) => {
  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(path.resolve(`working${separator}part`));
  try {
    await expect(
      runNodeJoin(link, { service: true, shellIncludeRoots: "./shared" }),
    ).rejects.toThrow(error);
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.stateReady).not.toHaveBeenCalled();
    expect(mocks.key).not.toHaveBeenCalled();
    expect(mocks.enroll).not.toHaveBeenCalled();
    expect(mocks.enrollV2).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.install).not.toHaveBeenCalled();
  } finally {
    cwd.mockRestore();
    platform.mockRestore();
  }
});
test("failed admission preserves the saved endpoint and never installs", async () => {
  mocks.enroll.mockRejectedValueOnce(new Error("Possible claw substitution"));
  await expect(runNodeJoin(link, { service: true })).rejects.toThrow("substitution");
  expect(mocks.run).not.toHaveBeenCalled();
  expect(mocks.install).not.toHaveBeenCalled();
});
test("missing Discovery configuration fails before key creation or mail", async () => {
  mocks.load.mockResolvedValueOnce(null);
  await expect(runNodeJoin(link, {})).rejects.toThrow("--discovery-url");
  expect(mocks.key).not.toHaveBeenCalled();
  expect(mocks.enroll).not.toHaveBeenCalled();
});

test("uses the link's Discovery origin when no flag is given, and the flag still wins", async () => {
  mocks.load.mockResolvedValue(null);
  const carried = buildNodeJoinLink({
    ...parseNodeJoinLink(link)!,
    discovery_url: "https://carried.example",
  });
  await runNodeJoin(carried, {});
  expect(mocks.enroll).toHaveBeenLastCalledWith(
    expect.objectContaining({ discoveryUrl: "https://carried.example" }),
  );
  await runNodeJoin(carried, { discoveryUrl: "https://override.example" });
  expect(mocks.enroll).toHaveBeenLastCalledWith(
    expect.objectContaining({ discoveryUrl: "https://override.example" }),
  );
});

test("does not install after a runner exits without a successful first hello", async () => {
  mocks.run.mockResolvedValueOnce(undefined);
  await expect(runNodeJoin(link, { service: true })).rejects.toThrow("service was not installed");
  expect(mocks.install).not.toHaveBeenCalled();
});

const v2Link = `openclaw-node://build.example/join#${new URLSearchParams({ v: "2", clawId: "c:build", generation: "g2", bindingDigest: "A".repeat(43), inviteId: "fbcf4bfb-3a7f-46b8-b817-22218c9f69bf", secret: "B".repeat(42) + "A" })}`;

test("v2 service join passes the selected manifest and does not hand off the invitation or request capability", async () => {
  const enrolled = { v: 2, requestId: "synthetic-request-capability" };
  mocks.enrollV2.mockResolvedValueOnce(enrolled);
  await runNodeJoin(v2Link, {
    displayName: "Build",
    service: true,
    commands: ["system.run"],
    discoveryUrl: "https://v2.example/",
  });
  expect(mocks.enrollV2).toHaveBeenCalledWith(
    expect.objectContaining({
      link: expect.objectContaining({ clawId: "c:build", generation: "g2" }),
      description: { display_name: "Build", platform: process.platform, ...prepared.manifest },
      discoveryUrl: "https://v2.example",
    }),
  );
  expectPartialCall(mocks.run, {
    gatewayTarget: { kind: "openclaw-id", openclawId: enrolled },
    preparedRuntime: prepared,
    stopAfterFirstConnect: true,
  });
  expect(mocks.install).toHaveBeenCalledWith({
    displayName: "Build",
    commands: ["system.run"],
    allCommands: undefined,
    force: true,
  });
  expect(mocks.enroll).not.toHaveBeenCalled();
  expect(mocks.key).not.toHaveBeenCalled();
});

test("v2 never falls back to legacy enrollment or service install on refusal", async () => {
  mocks.enrollV2.mockRejectedValueOnce(new Error("Denied"));
  await expect(runNodeJoin(v2Link, { service: true })).rejects.toThrow("Denied");
  await expect(runNodeJoin(v2Link + "&v=1", {})).rejects.toThrow("Invalid");
  mocks.load.mockResolvedValueOnce({
    gateway: { kind: "openclaw-id", openclawId: { v: 2, discoveryUrl: "https://v2.example" } },
  });
  await expect(runNodeJoin(link, {})).rejects.toThrow("requires a v2 invitation");
  expect(mocks.enrollV2).toHaveBeenCalledTimes(1);
  expect(mocks.key).not.toHaveBeenCalled();
  expect(mocks.enroll).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
  expect(mocks.install).not.toHaveBeenCalled();
});

const savedV2 = {
  v: 2,
  hostname: "build.example",
  clawId: "c:build",
  generation: "g2",
  discoveryUrl: "https://v2.example",
};

test("v2 join refuses a node that is still admitted and leaves the new invitation unused", async () => {
  mocks.load.mockResolvedValueOnce({
    nodeId: "fixture-node",
    gateway: { kind: "openclaw-id", openclawId: savedV2 },
  });
  mocks.refreshV2.mockResolvedValueOnce({ grantId: "grant" });
  await expect(runNodeJoin(v2Link, { service: true })).rejects.toThrow(
    "already admitted to build.example",
  );
  expect(mocks.refreshV2).toHaveBeenCalledWith(savedV2, expect.any(AbortSignal));
  expect(mocks.enrollV2).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
  expect(mocks.install).not.toHaveBeenCalled();
});

test("v2 join keeps the saved node when its admission cannot be confirmed", async () => {
  mocks.load.mockResolvedValueOnce({
    nodeId: "fixture-node",
    gateway: { kind: "openclaw-id", openclawId: savedV2 },
  });
  mocks.refreshV2.mockRejectedValueOnce(new NodeDiscoveryError("unavailable"));
  await expect(runNodeJoin(v2Link, {})).rejects.toBeInstanceOf(NodeDiscoveryError);
  expect(mocks.enrollV2).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
});

test("v2 join enrolls again after the owner removed the node or reset the claw", async () => {
  const enrolled = { v: 2, requestId: "synthetic-request-capability" };
  mocks.enrollV2.mockResolvedValue(enrolled);
  mocks.load.mockResolvedValueOnce({
    nodeId: "fixture-node",
    gateway: { kind: "openclaw-id", openclawId: savedV2 },
  });
  mocks.refreshV2.mockRejectedValueOnce(new OpenClawIdNodeRemovedError());
  await runNodeJoin(v2Link, {});
  expect(mocks.enrollV2).toHaveBeenCalledTimes(1);
  mocks.load.mockResolvedValueOnce({
    nodeId: "fixture-node",
    gateway: { kind: "openclaw-id", openclawId: { ...savedV2, generation: "g1" } },
  });
  await runNodeJoin(v2Link, {});
  expect(mocks.refreshV2).toHaveBeenCalledTimes(1);
  expect(mocks.enrollV2).toHaveBeenCalledTimes(2);
  expect(mocks.run).toHaveBeenLastCalledWith(
    expect.objectContaining({ gatewayTarget: { kind: "openclaw-id", openclawId: enrolled } }),
  );
});

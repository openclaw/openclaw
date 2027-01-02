import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveExecWorkdir } from "../../agents/bash-tools.exec-workdir.js";
import { createBashSandboxConfig } from "../../agents/bash-tools.shared.js";
import { DEVICE_FOLDER_MANIFEST_REF } from "../../worker/device-folder.js";
import { createDispatchEnvironmentFixtures } from "./placement-dispatch-test-fixtures.js";
import { createPlacementSandbox } from "./placement-sandbox.js";
import { activePlacement } from "./placement-suite.test-support.js";
import type { WorkerEnvironmentService } from "./service.js";

const environmentId = "worker:environment-1";
const remoteWorkspaceDir = "/srv/openclaw/workspaces/session-1";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function remoteExecPlacement() {
  return activePlacement("session-1", {
    executionMode: "remote-exec",
    generation: 11,
    environmentId,
    activeOwnerEpoch: 7,
    remoteWorkspaceDir,
  });
}

function attachedEnvironment() {
  return {
    ...createDispatchEnvironmentFixtures().attached,
    environmentId,
    ownerEpoch: 7,
    sshEndpoint: {
      host: "worker.example.test",
      port: 2202,
      fallbackPorts: [22],
      user: "worker",
      hostKey: "ssh-ed25519 AAAA",
      keyRef: { source: "file", provider: "worker-keys", id: "/key" },
    },
  } satisfies NonNullable<ReturnType<WorkerEnvironmentService["get"]>>;
}

function nodeEnvironment() {
  return {
    ...attachedEnvironment(),
    providerId: "device",
    nodeDeviceId: "paired-node-1",
    sharedHost: true,
    sshEndpoint: null,
  };
}

function sandboxFor(
  environments: Parameters<typeof createPlacementSandbox>[0]["environments"],
  placement = remoteExecPlacement(),
  nativeTools?: true,
) {
  return createPlacementSandbox({
    environments,
    placement,
    workspaceDir: "/local/managed-worktree",
    ...(nativeTools ? { nativeTools } : {}),
  });
}

it("binds the exact SSH managed worktree and placement generation into the runtime", async () => {
  const placement = remoteExecPlacement();
  const environment = attachedEnvironment();
  const resolveSshIdentity = vi.fn(async () => ({
    kind: "material" as const,
    contents: "private-key-material",
  }));

  const sandbox = await sandboxFor({ get: () => environment, resolveSshIdentity }, placement);

  expect(resolveSshIdentity).toHaveBeenCalledWith(environmentId);
  expect(sandbox).toMatchObject({
    enabled: true,
    placementExecutionMode: "remote-exec",
    backendId: "ssh",
    runtimeId: "remote-exec:worker:environment-1:7:11",
    workspaceDir: "/local/managed-worktree",
    containerWorkdir: remoteWorkspaceDir,
    backend: { workdir: remoteWorkspaceDir, workdirRoots: [remoteWorkspaceDir] },
  });
  for (const key of ["placementEnvironmentId", "placementSessionId", "placementOwnerEpoch"]) {
    expect(sandbox).not.toHaveProperty(key);
  }
});

it.each([
  { platform: "POSIX", nodeWorkspaceDir: remoteWorkspaceDir },
  {
    platform: "Windows",
    nodeWorkspaceDir: String.raw`C:\Users\Node\.openclaw\node-host\workspaces\session-1`,
  },
])(
  "binds an exact $platform paired-node worktree without inventing an SSH backend or filesystem bridge",
  async ({ nodeWorkspaceDir }) => {
    const placement = { ...remoteExecPlacement(), remoteWorkspaceDir: nodeWorkspaceDir };
    const environment = nodeEnvironment();
    const resolveSshIdentity = vi.fn();

    const sandbox = await sandboxFor({ get: () => environment, resolveSshIdentity }, placement);

    expect(sandbox).toMatchObject({
      enabled: true,
      placementExecutionMode: "remote-exec",
      placementNodeId: "paired-node-1",
      placementEnvironmentId: environmentId,
      placementSessionId: "session-1",
      placementOwnerEpoch: 7,
      backendId: "node",
      runtimeId: "remote-exec:worker:environment-1:7:11",
      workspaceDir: "/local/managed-worktree",
      containerWorkdir: nodeWorkspaceDir,
    });
    expect([sandbox.backend, sandbox.fsBridge]).toEqual([undefined, undefined]);
    expect(resolveSshIdentity).not.toHaveBeenCalled();
  },
);

it("keeps the identity-only device sandbox for plugin harnesses", async () => {
  const sandbox = await sandboxFor({ get: () => nodeEnvironment() });

  expect(sandbox).toMatchObject({
    placementExecutionMode: "remote-exec",
    backendId: "node",
    placementNodeId: "paired-node-1",
  });
  expect(sandbox.backend).toBeUndefined();
  expect(sandbox.fsBridge).toBeUndefined();
  expect(sandbox.tools.allow).toContain("exec");
});

it("attaches the node sandbox backend and filesystem bridge for native OpenClaw tools", async () => {
  const openNodeSandboxProcess = vi.fn<WorkerEnvironmentService["openNodeSandboxProcess"]>();

  const sandbox = await sandboxFor(
    { get: () => nodeEnvironment(), openNodeSandboxProcess },
    remoteExecPlacement(),
    true,
  );

  expect(sandbox).toMatchObject({
    placementExecutionMode: "remote-exec",
    backendId: "node",
    placementNodeId: "paired-node-1",
    runtimeId: "remote-exec:worker:environment-1:7:11",
    containerWorkdir: remoteWorkspaceDir,
    backend: { id: "node", configLabel: "paired-node-1", workdirRoots: [remoteWorkspaceDir] },
  });
  expect(sandbox.tools).toEqual({});
  expect(sandbox.fsBridge).toBeDefined();
  expect(openNodeSandboxProcess).not.toHaveBeenCalled();
});

it("validates a device folder on its paired node without a Gateway copy", async () => {
  const workspaceDir = path.join(tempDirs.make("openclaw-device-folder-"), "node-only");
  const validateWorkdir = vi.fn(async (cwd: string) =>
    cwd === `${remoteWorkspaceDir}/missing` ? null : cwd,
  );
  const resolverFor = async (workspaceBaseManifestRef: string) => {
    const context = await createPlacementSandbox({
      environments: { get: nodeEnvironment, openNodeSandboxProcess: vi.fn() },
      placement: { ...remoteExecPlacement(), workspaceBaseManifestRef },
      workspaceDir,
      nativeTools: true,
    });
    const sandbox = { ...createBashSandboxConfig(context), validateWorkdir };
    return (workdir?: string) => resolveExecWorkdir({ host: "sandbox", sandbox, workdir });
  };

  const mirrored = await resolverFor("manifest");
  await expect(mirrored()).resolves.toEqual({
    kind: "unavailable",
    requestedCwd: remoteWorkspaceDir,
  });
  expect(validateWorkdir).not.toHaveBeenCalled();

  const resolve = await resolverFor(DEVICE_FOLDER_MANIFEST_REF);
  await expect(resolve()).resolves.toMatchObject({
    kind: "sandbox",
    containerCwd: remoteWorkspaceDir,
  });
  const subdirs = ["src", String.raw`reports\2026`, "reports/2026"];
  for (const subdir of subdirs) {
    const cwd = `${remoteWorkspaceDir}/${subdir}`;
    await expect(resolve(subdir)).resolves.toEqual({
      kind: "sandbox",
      hostCwd: cwd,
      containerCwd: cwd,
    });
  }
  for (const requestedCwd of ["missing", "../other", `${remoteWorkspaceDir}-other`]) {
    await expect(resolve(requestedCwd)).resolves.toEqual({ kind: "unavailable", requestedCwd });
  }
  expect(validateWorkdir.mock.calls).toEqual([
    [remoteWorkspaceDir],
    ...subdirs.map((subdir) => [`${remoteWorkspaceDir}/${subdir}`]),
    [`${remoteWorkspaceDir}/missing`],
  ]);
});

it("refuses worker-local inference only for the native OpenClaw node sandbox", async () => {
  const environment = {
    ...nodeEnvironment(),
    profileSnapshot: { settings: { device: "paired-node-1", inference: "worker" } },
  };
  const openNodeSandboxProcess = vi.fn<WorkerEnvironmentService["openNodeSandboxProcess"]>();

  await expect(sandboxFor({ get: () => environment })).resolves.toMatchObject({
    backendId: "node",
  });
  await expect(
    sandboxFor({ get: () => environment, openNodeSandboxProcess }, remoteExecPlacement(), true),
  ).rejects.toThrow("dispatch the session to another cloud device or run it on the Gateway");
  await expect(
    createPlacementSandbox({
      config: { cloudWorkers: { requiredProfile: environment.profileId } },
      environments: { get: () => environment, openNodeSandboxProcess },
      placement: remoteExecPlacement(),
      workspaceDir: "/local/managed-worktree",
      nativeTools: true,
    }),
  ).rejects.toThrow(`After an operator switches required profile "${environment.profileId}"`);
  expect(openNodeSandboxProcess).not.toHaveBeenCalled();
});

it.each([
  { label: "POSIX root", workspaceDir: "/" },
  { label: "Windows root", workspaceDir: "C:\\" },
  { label: "POSIX traversal", workspaceDir: "/srv/../workspace" },
  { label: "Windows traversal", workspaceDir: String.raw`C:\Users\..\workspace` },
  { label: "Windows drive-relative path", workspaceDir: "C:workspace" },
  { label: "Windows rooted path without a drive", workspaceDir: String.raw`\workspace` },
  { label: "Windows UNC path", workspaceDir: String.raw`\\server\share\workspace` },
  { label: "mixed Windows separators", workspaceDir: String.raw`C:\Users/workspace` },
  { label: "POSIX trailing separator", workspaceDir: "/srv/workspace/" },
  { label: "Windows trailing separator", workspaceDir: "C:\\Users\\workspace\\" },
])("rejects an ambiguous or noncanonical paired-node $label", async ({ workspaceDir }) => {
  const environment = nodeEnvironment();

  await expect(
    sandboxFor(
      { get: () => environment },
      { ...remoteExecPlacement(), remoteWorkspaceDir: workspaceDir },
    ),
  ).rejects.toThrow("invalid managed workspace path");
});

it("rejects Windows workspace paths for the POSIX SSH carrier", async () => {
  const environment = attachedEnvironment();
  const resolveSshIdentity = vi.fn();

  await expect(
    sandboxFor(
      { get: () => environment, resolveSshIdentity },
      { ...remoteExecPlacement(), remoteWorkspaceDir: String.raw`C:\Users\Node\workspace` },
    ),
  ).rejects.toThrow("invalid managed workspace path");
  expect(resolveSshIdentity).not.toHaveBeenCalled();
});

it.each([
  {
    label: "stale owner epoch",
    replacement: { ownerEpoch: 8 },
  },
  {
    label: "different attached session",
    replacement: { attachedSessionIds: ["replacement-session"] },
  },
  {
    label: "different SSH endpoint",
    replacement: {
      sshEndpoint: { ...attachedEnvironment().sshEndpoint, host: "replacement.example.test" },
    },
  },
])("rejects a $label after awaited SSH identity preparation", async ({ replacement }) => {
  const placement = remoteExecPlacement();
  let environment = attachedEnvironment();
  const resolveSshIdentity = vi.fn(async () => {
    environment = { ...environment, ...replacement };
    return { kind: "material" as const, contents: "private-key-material" };
  });

  await expect(
    sandboxFor({ get: () => environment, resolveSshIdentity }, placement),
  ).rejects.toThrow("lost its exact environment");
});

it.each([
  { label: "node identity", replacement: { nodeDeviceId: "replacement-node" } },
  {
    label: "environment identity",
    replacement: { environmentId: "worker:replacement-environment" },
  },
  { label: "owner epoch", replacement: { ownerEpoch: 8 } },
  { label: "session identity", replacement: { attachedSessionIds: ["replacement-session"] } },
])(
  "rejects a paired node's replaced $label before returning its sandbox",
  async ({ replacement }) => {
    const placement = remoteExecPlacement();
    const environment = nodeEnvironment();
    const get = vi
      .fn<WorkerEnvironmentService["get"]>()
      .mockReturnValueOnce(environment)
      .mockReturnValueOnce({ ...environment, ...replacement });

    await expect(sandboxFor({ get }, placement)).rejects.toThrow("lost its exact environment");
  },
);

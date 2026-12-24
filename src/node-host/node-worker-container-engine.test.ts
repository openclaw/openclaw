import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolveNodeStartupTlsEnvironment } from "../bootstrap/node-startup-env.js";
import { allowOnly } from "../bootstrap/node-startup-env.test-support.js";
import { runExec } from "../process/exec.js";
import { restoreAndResetMocks } from "../test-utils/mock-cleanup.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import {
  createNodeWorkerContainer,
  type NodeWorkerContainerEngine,
} from "./node-worker-container-engine.js";
import { snapshotNodeWorkerEnv } from "./node-worker-environment.js";

vi.mock("../process/exec.js", () => ({ runExec: vi.fn() }));

afterEach(restoreAndResetMocks);

it.each([
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
])("mounts the auto-resolved Linux system CA bundle %s read-only", async (systemCa) => {
  await withTempDir("node-worker-container-ca-", async (root) => {
    const certificatePath = path.join(root, "host-system-ca.pem");
    fs.writeFileSync(certificatePath, "synthetic system CA");
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const access = vi.spyOn(fs, "accessSync").mockImplementation(allowOnly(systemCa));
    const startupEnv = resolveNodeStartupTlsEnvironment({
      env: {},
      execPath: "/home/test/.local/share/mise/installs/node/26.12.1/bin/node",
    });
    expect(startupEnv.NODE_EXTRA_CA_CERTS).toBe(systemCa);
    access.mockRestore();
    const env = snapshotNodeWorkerEnv({
      ...startupEnv,
      NODE_COMPILE_CACHE: path.join(root, "compile-cache"),
    });
    vi.spyOn(fs.realpathSync, "native").mockReturnValue(certificatePath);
    vi.mocked(runExec)
      .mockResolvedValueOnce({ stdout: "synthetic-daemon\n", stderr: "" })
      .mockResolvedValueOnce({ stdout: `${"a".repeat(64)}\n`, stderr: "" });

    await createNodeWorkerContainer(containerEngine("docker"), {
      ...launch,
      env,
    });

    const args = vi.mocked(runExec).mock.calls.at(-1)?.[1] ?? [];
    expect(args.filter((arg) => arg.startsWith("type=bind,"))).toEqual([
      "type=bind,source=/synthetic/bundles/current,target=/synthetic/bundles/current,readonly",
      "type=bind,source=/synthetic/workspace,target=/synthetic/workspace",
      `type=bind,source=${certificatePath},target=${certificatePath},readonly`,
    ]);
    expect(args).toContain(`NODE_EXTRA_CA_CERTS=${certificatePath}`);
  });
});

it.each(["custom host file", "workspace symlink"])(
  "rejects a CA outside the admitted mounts through a %s",
  async (kind) => {
    await withTempDir("node-worker-container-ca-", async (root) => {
      const certificatePath = path.join(root, "host-ca.pem");
      const workspaceDir = path.join(root, "workspace");
      fs.mkdirSync(workspaceDir);
      fs.writeFileSync(certificatePath, "synthetic custom CA");
      const alias = path.join(workspaceDir, "ca.pem");
      fs.symlinkSync(certificatePath, alias);
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");

      await expect(
        createNodeWorkerContainer(containerEngine("docker"), {
          ...launch,
          workspaceDir,
          env: { NODE_EXTRA_CA_CERTS: kind === "workspace symlink" ? alias : certificatePath },
        }),
      ).rejects.toThrow("outside its admitted bundle or session workspace");
      expect(runExec).not.toHaveBeenCalled();
    });
  },
);

it("preserves an explicit custom CA inside the session workspace", async () => {
  await withTempDir("node-worker-container-ca-", async (workspaceDir) => {
    const certificatePath = path.join(workspaceDir, "custom-ca.pem");
    fs.writeFileSync(certificatePath, "synthetic custom CA");
    const canonicalCertificate = fs.realpathSync.native(certificatePath);
    vi.mocked(runExec)
      .mockResolvedValueOnce({ stdout: "synthetic-daemon\n", stderr: "" })
      .mockResolvedValueOnce({ stdout: `${"a".repeat(64)}\n`, stderr: "" });

    await createNodeWorkerContainer(containerEngine("docker"), {
      ...launch,
      workspaceDir: fs.realpathSync.native(workspaceDir),
      env: { NODE_EXTRA_CA_CERTS: certificatePath },
    });

    const args = vi.mocked(runExec).mock.calls.at(-1)?.[1] ?? [];
    expect(args).toContain(`NODE_EXTRA_CA_CERTS=${canonicalCertificate}`);
    expect(args.filter((arg) => arg.startsWith("type=bind,"))).toHaveLength(2);
  });
});

it("does not mount a directory at a system CA bundle path", async () => {
  await withTempDir("node-worker-container-ca-", async (directory) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.spyOn(fs.realpathSync, "native").mockReturnValue(directory);
    await expect(
      createNodeWorkerContainer(containerEngine("docker"), {
        ...launch,
        env: { NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt" },
      }),
    ).rejects.toThrow("outside its admitted bundle or session workspace");
    expect(runExec).not.toHaveBeenCalled();
  });
});

const launch = {
  bundleRoot: "/synthetic/bundles",
  bundleEntry: "/synthetic/bundles/current/worker.mjs",
  workspaceDir: "/synthetic/workspace",
  gatewayNamespace: "gateway-test",
  launchId: "launch-test",
  env: { SUPPLIED_SECRET: "synthetic-private-value" },
};

function containerEngine(id: NodeWorkerContainerEngine["id"]): NodeWorkerContainerEngine {
  return {
    id,
    command: `/synthetic/private/bin/${id}`,
    target: createHash("sha256").update("docker\0synthetic-daemon").digest("hex"),
    env: { DOCKER_HOST: "unix:///synthetic/docker.sock" },
  };
}

it.each([
  { id: "docker", operation: "info", timedOut: true },
  { id: "podman", operation: "info", timedOut: true },
  { id: "docker", operation: "create", timedOut: true },
  { id: "docker", operation: "info", timedOut: false },
] as const)(
  "preserves $id $operation failure diagnostics (timeout=$timedOut)",
  async ({ id, operation, timedOut }) => {
    const failure = Object.assign(
      new Error(timedOut ? "Command timed out" : "daemon unavailable"),
      { timedOut },
    );
    if (operation === "create") {
      vi.mocked(runExec).mockResolvedValueOnce({ stdout: "synthetic-daemon\n", stderr: "" });
    }
    vi.mocked(runExec).mockRejectedValueOnce(failure);
    const engine = containerEngine(id);
    const result = createNodeWorkerContainer(engine, launch);
    const timeoutMs = operation === "create" ? 300_000 : 30_000;
    if (timedOut) {
      await expect(result).rejects.toMatchObject({
        message: `Container command timed out after ${timeoutMs} milliseconds: ${id} ${operation}`,
        cause: failure,
      });
    } else {
      await expect(result).rejects.toBe(failure);
    }
    expect(runExec).toHaveBeenCalledTimes(operation === "create" ? 2 : 1);
    expect(runExec).toHaveBeenLastCalledWith(
      engine.command,
      expect.arrayContaining(
        operation === "create"
          ? ["create", "SUPPLIED_SECRET=synthetic-private-value"]
          : ["info", "--format"],
      ),
      expect.objectContaining({ timeoutMs, logOutput: false }),
    );
  },
);

it("mounts an explicit private HOME without using the device folder for internal state", async () => {
  vi.mocked(runExec)
    .mockResolvedValueOnce({ stdout: "synthetic-daemon\n", stderr: "" })
    .mockResolvedValueOnce({ stdout: `${"a".repeat(64)}\n`, stderr: "" });
  await createNodeWorkerContainer(containerEngine("docker"), {
    ...launch,
    homeDir: '/synthetic/acme, "inc"/session-home',
  });
  expect(runExec).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.arrayContaining([
      'type=bind,"source=/synthetic/acme, ""inc""/session-home","target=/synthetic/acme, ""inc""/session-home"',
      'HOME=/synthetic/acme, "inc"/session-home',
      "type=bind,source=/synthetic/workspace,target=/synthetic/workspace",
    ]),
    expect.any(Object),
  );
});

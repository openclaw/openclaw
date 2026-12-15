import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { beforeEach, expect, it, vi } from "vitest";
import { DOCKER_SANDBOX_ENGINE, execContainer } from "./container-engine.js";
import {
  resolveSharedWorkspaceRecoveryMounts,
  startSharedWorkspaceRecoveryHelper,
} from "./shared-workspace-recovery-helper.js";

vi.mock("./container-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./container-engine.js")>()),
  execContainer: vi.fn(),
}));

const targetId = "1".repeat(64);
const helperId = "2".repeat(64);
const imageId = `sha256:${"3".repeat(64)}`;
const start = () =>
  startSharedWorkspaceRecoveryHelper({
    engine: DOCKER_SANDBOX_ENGINE,
    id: targetId,
    key: "migration-key",
    assertCurrent: () => {},
  });

beforeEach(() => {
  vi.mocked(execContainer)
    .mockReset()
    .mockImplementation(async (_engine, args) => {
      const stdout = args[0] === "inspect" ? '""' : args[0] === "image" ? imageId : helperId;
      return { code: 0, stdout, stderr: "" };
    });
});

it.each(["host", "container:foreign", "ns:/proc/1/ns/pid"])(
  "refuses the non-private target PID namespace %s before starting a helper",
  async (mode) => {
    vi.mocked(execContainer).mockResolvedValueOnce({
      code: 0,
      stdout: JSON.stringify(mode),
      stderr: "",
    });
    await expect(start()).rejects.toThrow("private PID namespace");
    expect(vi.mocked(execContainer)).toHaveBeenCalledTimes(1);
  },
);

it("starts only the pinned image with bounded access to the exact target", async () => {
  expect(await start()).toBe(helperId);
  const image = vi.mocked(execContainer).mock.calls.find(([, args]) => args[0] === "image")![1];
  expect(image.at(-1)).toMatch(/^docker\.io\/library\/debian:trixie-slim@sha256:[a-f0-9]{64}$/u);
  const args = vi.mocked(execContainer).mock.calls.find(([, argv]) => argv[0] === "run")![1];
  expect(args).toContain("--rm");
  expect(args).toContain("--pull=never");
  expect(args).toContain("--read-only");
  expect(args.slice(args.indexOf("--network"), args.indexOf("--network") + 2)).toEqual([
    "--network",
    "none",
  ]);
  expect(args.slice(args.indexOf("--pid"), args.indexOf("--pid") + 2)).toEqual([
    "--pid",
    `container:${targetId}`,
  ]);
  expect(args.filter((_, index) => args[index - 1] === "--cap-add")).toEqual([
    "SYS_PTRACE",
    "DAC_READ_SEARCH",
  ]);
  expect(args).not.toContain("--privileged");
  expect(args).not.toContain("--volume");
  expect(args.slice(-2)).toEqual([imageId, "3600"]);
});

it("uses the target AppArmor profile for protected process access", async () => {
  vi.mocked(execContainer).mockResolvedValueOnce({ code: 0, stdout: '"private"', stderr: "" });
  vi.mocked(execContainer).mockResolvedValueOnce({
    code: 0,
    stdout: '"docker-default"',
    stderr: "",
  });
  await start();
  const args = vi.mocked(execContainer).mock.calls.find(([, argv]) => argv[0] === "run")![1];
  expect(args).toContain("apparmor=docker-default");
  expect(args).not.toContain("apparmor=unconfined");
});

it.skipIf(process.platform !== "linux")(
  "resolves mount aliases within the target root",
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "recovery-mount-alias-"));
    try {
      await fs.mkdir(path.join(root, "run", "data"), { recursive: true });
      await fs.mkdir(path.join(root, "run", "owned"));
      await fs.mkdir(path.join(root, "run", "trailing\n"));
      await fs.mkdir(path.join(root, "var"));
      await fs.symlink("/run", path.join(root, "var", "run"));
      await fs.symlink("../run", path.join(root, "var", "relative"));
      await fs.symlink("/run/trailing\n", path.join(root, "newline"));
      await fs.symlink("loop", path.join(root, "loop"));
      vi.mocked(execContainer).mockImplementation(async (_engine, args) => {
        const scriptIndex = args.indexOf("-c") + 1;
        const result = await promisify(execFile)("/bin/sh", [
          "-c",
          args[scriptIndex]!.replaceAll("/proc/1/root", root),
          ...args.slice(scriptIndex + 1),
        ]);
        return { code: 0, ...result };
      });
      const resolve = (destinations: string[]) =>
        resolveSharedWorkspaceRecoveryMounts({
          engine: DOCKER_SANDBOX_ENGINE,
          helperId,
          mounts: destinations.map((destination) => ({
            type: "bind",
            source: "/host",
            destination,
            writable: false,
          })),
          assertCurrent: () => {},
        });
      expect(
        (await resolve(["/var/run/data", "/var/relative/owned", "/newline"])).map(
          (mount) => mount.destination,
        ),
      ).toEqual(["/run/data", "/run/owned", "/run/trailing\n"]);
      await expect(resolve(["/loop"])).rejects.toThrow();
      await expect(resolve(["/missing"])).rejects.toThrow();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

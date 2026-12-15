import { beforeEach, expect, it, vi } from "vitest";
import { DOCKER_SANDBOX_ENGINE, execContainer } from "./container-engine.js";
import { startSharedWorkspaceRecoveryHelper } from "./shared-workspace-recovery-helper.js";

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

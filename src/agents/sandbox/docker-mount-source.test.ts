import fs from "node:fs";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unstubGlobalsAndEnvs } from "../../test-utils/mock-cleanup.js";
import { DOCKER_SANDBOX_ENGINE, execContainer, PODMAN_SANDBOX_ENGINE } from "./container-engine.js";
import {
  parseInspectedSandboxMounts,
  sharedSourcesOverlapWorkspace,
  resolveDockerSourceNamespace,
  translateSandboxMountSources,
} from "./docker-mount-source.js";

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  default: {
    readFileSync: vi.fn(),
    readlinkSync: vi.fn(),
    existsSync: vi.fn(),
    realpathSync: vi.fn(),
  },
}));
vi.mock("node:os", () => ({ default: { hostname: vi.fn() } }));
vi.mock("./container-engine.js", () => ({
  DOCKER_SANDBOX_ENGINE: { id: "docker", command: "docker", displayName: "Docker" },
  PODMAN_SANDBOX_ENGINE: { id: "podman", command: "podman", displayName: "Podman" },
  execContainer: vi.fn(),
}));

const id = "a".repeat(64);
const identity = JSON.stringify(["test-boot", "mnt:[123]"]);
const wireMount = {
  Type: "bind",
  Source: "/host/project",
  Destination: "/gateway/workspace",
  RW: true,
};
const inspected = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: "", code: 0 });
const inspectContainer = (overrides = {}) =>
  inspected({ Id: id, Mounts: [wireMount], ...overrides });
const resolveNamespace = () => resolveDockerSourceNamespace(DOCKER_SANDBOX_ENGINE);
let target = 0;

function translateSandboxMountSource(
  params: Partial<Parameters<typeof translateSandboxMountSources>[0]>,
): string {
  return translateSandboxMountSources({
    source: "/gateway/workspace",
    allowedRoots: ["/gateway/workspace"],
    mounts: parseInspectedSandboxMounts([wireMount]),
    readOnly: false,
    containerPath: "/workspace",
    shadowedTargets: [],
    ...params,
  })[0]!.hostPath;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("process", { ...process, platform: "linux" });
  vi.stubEnv("DOCKER_CONTEXT", `test-${++target}`);
  vi.mocked(os.hostname).mockReturnValue("gateway-hostname");
  vi.mocked(fs.existsSync).mockImplementation((file) => file === "/.dockerenv");
  vi.mocked(fs.readlinkSync).mockReturnValue("mnt:[123]");
  vi.mocked(fs.readFileSync).mockImplementation((file) =>
    file === "/proc/sys/kernel/random/boot_id" ? "test-boot\n" : "0::/\n",
  );
  vi.mocked(fs.realpathSync).mockImplementation((file) => String(file));
  vi.mocked(execContainer).mockImplementation(async (_engine, args) =>
    args[0] === "inspect" ? inspectContainer() : { stdout: identity, stderr: "", code: 0 },
  );
});
afterEach(unstubGlobalsAndEnvs);

describe("Docker source namespace", () => {
  it("checks nested private projections while allowing the shared workspace and unrelated binds", async () => {
    const root = "/gateway/workspace";
    const privateDir = root + "/workspace-" + "a".repeat(32);
    const shared = root + "/shared";
    const mounts = parseInspectedSandboxMounts([
      wireMount,
      { ...wireMount, Source: "/assets", Destination: privateDir + "/assets" },
      { ...wireMount, Source: "/team", Destination: shared + "/team" },
    ]);
    for (const source of [
      "/assets",
      "/assets/nested",
      "/host/project",
      "/host/project/workspace-" + "a".repeat(32),
    ]) {
      await expect(sharedSourcesOverlapWorkspace([source], shared, true, mounts)).resolves.toBe(
        true,
      );
      await expect(
        sharedSourcesOverlapWorkspace([source], privateDir, false, mounts),
      ).resolves.toBe(true);
    }
    await expect(
      sharedSourcesOverlapWorkspace(
        ["/team", "/host/project/shared", "/other"],
        shared,
        true,
        mounts,
      ),
    ).resolves.toBe(false);
  });

  it("checks a nested private source under a different configured root", async () => {
    const root = "/gateway/workspace";
    const other = root + "/elsewhere";
    const mounts = parseInspectedSandboxMounts([
      wireMount,
      {
        ...wireMount,
        Source: "/private-data",
        Destination: other + "/workspace-" + "c".repeat(32) + "/assets",
      },
    ]);
    await expect(
      sharedSourcesOverlapWorkspace(["/private-data"], root + "/team/shared", true, mounts, [
        other,
      ]),
    ).resolves.toBe(true);
    await expect(
      sharedSourcesOverlapWorkspace(["/reviewed"], root + "/team/shared", true, mounts, [other]),
    ).resolves.toBe(false);
  });

  it("proves a custom hostname on private cgroup v2 before accepting mounts, and shares the snapshot", async () => {
    const [first, second] = await Promise.all([resolveNamespace(), resolveNamespace()]);
    expect(first).toEqual(parseInspectedSandboxMounts([wireMount]));
    expect(second).toBe(first);
    expect(execContainer).toHaveBeenCalledTimes(2);
    expect(vi.mocked(execContainer).mock.calls[0]?.[1][4]).toContain("{{json .ID}}");
  });

  it("sets standalone script mode inside docker exec", async () => {
    vi.stubGlobal("__openclawStandaloneRootUrl", "file:///runtime/");
    await resolveNamespace();
    expect(vi.mocked(execContainer).mock.calls[1]?.[1]).toEqual([
      "exec",
      "--env",
      "BUN_BE_BUN=1",
      id,
      process.execPath,
      "-e",
      expect.any(String),
    ]);
  });

  it("uses a mountinfo container ID when the hostname is not a Docker name", async () => {
    vi.mocked(fs.readFileSync).mockImplementation((file) =>
      file === "/proc/self/mountinfo"
        ? `1 2 0:1 /var/lib/docker/containers/${id}/hostname /etc/hostname rw - ext4 /dev/test rw`
        : file === "/proc/sys/kernel/random/boot_id"
          ? "test-boot"
          : "0::/\n",
    );
    vi.mocked(execContainer).mockRejectedValueOnce(new Error("No such container"));
    await expect(resolveNamespace()).resolves.toHaveLength(1);
    expect(vi.mocked(execContainer).mock.calls[1]?.[1].at(-1)).toBe(id);
  });

  it.each(["/gateway/workspace", "/gateway/workspace/data"])(
    "rejects Docker --tmpfs at %s even when .Mounts only reports its bind ancestor",
    async (destination) => {
      vi.mocked(execContainer).mockResolvedValueOnce(
        inspectContainer({ Tmpfs: { [destination]: "rw,size=1m" } }),
      );
      const mounts = await resolveNamespace();
      expect(() => translateSandboxMountSource({ mounts: mounts! })).toThrow(
        /unsupported (?:nested )?tmpfs mount/,
      );
    },
  );

  it.each(["wrong-boot", "wrong-namespace", "invalid-id", "missing-mounts", "unavailable"])(
    "rejects %s without a wrong-path fallback and retries after recovery",
    async (failure) => {
      if (failure === "unavailable") {
        vi.mocked(execContainer).mockRejectedValueOnce(new Error("daemon unavailable"));
      } else if (failure === "invalid-id" || failure === "missing-mounts") {
        vi.mocked(execContainer).mockResolvedValueOnce(
          inspectContainer({
            Id: failure === "invalid-id" ? "short-id" : id,
            Mounts: failure === "missing-mounts" ? null : [wireMount],
          }),
        );
      } else {
        vi.mocked(execContainer)
          .mockResolvedValueOnce(inspectContainer())
          .mockResolvedValueOnce(
            inspected(
              failure === "wrong-boot" ? ["other-boot", "mnt:[123]"] : ["test-boot", "mnt:[456]"],
            ),
          );
      }
      await expect(resolveNamespace()).rejects.toThrow(
        "Connect Docker to the daemon that runs the Gateway",
      );
      await expect(resolveNamespace()).resolves.toHaveLength(1);
    },
  );

  it("leaves native Docker and Podman sources unchanged without self-inspection", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.readFileSync).mockReturnValue(
      `1 2 0:1 / /var/lib/docker/overlay2/${id}/merged rw - overlay overlay rw,lowerdir=/var/lib/docker/overlay2/${id}`,
    );
    await expect(resolveNamespace()).resolves.toBeUndefined();
    await expect(resolveDockerSourceNamespace(PODMAN_SANDBOX_ENGINE)).resolves.toBeUndefined();
    expect(execContainer).not.toHaveBeenCalled();
  });
});

describe("managed source translation", () => {
  it("keeps literal backslashes in inspected sources and Gateway mount selection", () => {
    const mounts = parseInspectedSandboxMounts([
      { ...wireMount, Source: "/host/a\\b", Destination: "/gateway/a\\b" },
      { ...wireMount, Source: "/host/a/b", Destination: "/gateway/a/b" },
    ]);
    for (const suffix of ["a\\b", "a/b"]) {
      expect(
        translateSandboxMountSource({
          source: `/gateway/${suffix}/leaf`,
          allowedRoots: [`/gateway/${suffix}`],
          mounts,
        }),
      ).toBe(`/host/${suffix}/leaf`);
    }
  });

  it("uses the longest segment prefix and preserves spaces", () => {
    const mounts = parseInspectedSandboxMounts([
      wireMount,
      { ...wireMount, Source: "/host/special skills", Destination: "/gateway/workspace/skills" },
    ]);
    expect(translateSandboxMountSource({ source: "/gateway/workspace/skills/demo", mounts })).toBe(
      "/host/special skills/demo",
    );
    expect(() =>
      translateSandboxMountSource({
        source: "/gateway/workspace-other",
        allowedRoots: ["/gateway/workspace-other"],
        mounts,
      }),
    ).toThrow("not backed by a Gateway bind mount");
  });

  it("does not reinterpret volume storage as a host bind", () => {
    const mounts = parseInspectedSandboxMounts([
      { ...wireMount, Type: "volume", Source: "/var/lib/docker/private" },
    ]);
    expect(() => translateSandboxMountSource({ mounts })).toThrow("unsupported volume mount");
  });

  it("rejects relative daemon sources", () => {
    expect(() => parseInspectedSandboxMounts([{ ...wireMount, Source: "relative" }])).toThrow(
      "invalid mount entry",
    );
    expect(() => parseInspectedSandboxMounts([wireMount], { relative: "rw" })).toThrow(
      "invalid tmpfs destination",
    );
  });

  it("maps a root destination without losing the separator", () => {
    expect(
      translateSandboxMountSource({
        source: "/workspace",
        allowedRoots: ["/workspace"],
        mounts: parseInspectedSandboxMounts([{ ...wireMount, Destination: "/" }]),
      }),
    ).toBe("/host/project/workspace");
  });

  it("does not grant writes through a read-only Gateway bind", () => {
    const params = {
      source: "/gateway/workspace",
      mounts: parseInspectedSandboxMounts([{ ...wireMount, RW: false }]),
    };
    expect(() => translateSandboxMountSource({ ...params, readOnly: false })).toThrow(
      "Use workspaceAccess=ro",
    );
    expect(translateSandboxMountSource({ ...params, readOnly: true })).toBe("/host/project");
  });

  it("checks symlink containment locally and never resolves a daemon source locally", () => {
    vi.mocked(fs.realpathSync).mockImplementation((file) =>
      file === "/gateway/workspace/escape" ? "/etc" : String(file),
    );
    expect(() => translateSandboxMountSource({ source: "/gateway/workspace/escape" })).toThrow(
      "escapes its Gateway workspace roots",
    );
    translateSandboxMountSource({});
    expect(
      vi.mocked(fs.realpathSync).mock.calls.some(([file]) => String(file).startsWith("/host/")),
    ).toBe(false);
  });
});

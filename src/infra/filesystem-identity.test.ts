import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDurableFilesystemIdentity } from "./filesystem-identity.js";

const kernel = vi.hoisted(() => ({ errno: 0, subvolume: 9123, failChild: false }));
vi.mock("node:child_process", async (load) => {
  const actual = await load<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: vi.fn(
      (file: string, args: string[], options: import("node:child_process").SpawnOptions) => {
        // Run the production probe on a real inherited descriptor. Only substitute the kernel replies.
        const mock = `
import fcntl, os, stat
if ${Number(kernel.failChild)}:
    raise SystemExit(1)
def ioctl(fd, request, buf, mutate):
    assert fd == 3 and stat.S_ISCHR(os.fstat(fd).st_mode) and mutate
    if request == 0x8400941f:
        assert len(buf) == 1024 and not hasattr(ioctl, "seen")
        if ${kernel.errno} == 25:
            raise OSError(25, "unsupported")
        ioctl.seen = True
        buf[16:32] = bytes.fromhex("00112233445566778899aabbccddeeff")
    else:
        assert ioctl.seen and request == 0xd0009412 and len(buf) == 4096
        assert int.from_bytes(buf[8:16], "little") == 256
        if ${kernel.errno} == 5:
            raise OSError(5, "lookup failed")
        buf[:8] = (${kernel.subvolume}).to_bytes(8, "little")
fcntl.ioctl = ioctl
`;
        return actual.spawn(file, [...args.slice(0, -1), mock + args.at(-1)], options);
      },
    ),
  };
});

describe.runIf(process.platform === "linux")("durable filesystem identity", () => {
  let fd: number;
  beforeEach(() => {
    fd = openSync("/dev/null", "r");
    kernel.errno = 0;
    kernel.failChild = false;
    kernel.subvolume = 9123;
    vi.mocked(spawn).mockClear();
  });
  afterEach(() => closeSync(fd));

  it("decodes the Btrfs filesystem UUID and containing subvolume from the kernel ABI", async () => {
    await expect(readDurableFilesystemIdentity(fd)).resolves.toEqual({
      version: 1,
      filesystem: "btrfs",
      filesystemId: "00112233-4455-6677-8899-aabbccddeeff",
      subvolumeId: "9123",
    });
    expect(spawn).toHaveBeenCalledExactlyOnceWith(
      "/usr/bin/python3",
      ["-I", "-S", "-c", expect.any(String)],
      expect.objectContaining({ stdio: ["ignore", "pipe", "ignore", fd], env: {} }),
    );
  });
  it.each([
    [25, "BTRFS_IOC_FS_INFO"],
    [5, "BTRFS_IOC_INO_LOOKUP"],
  ] as const)("rejects errno %i from %s", async (errno, operation) => {
    kernel.errno = errno;
    await expect(readDurableFilesystemIdentity(fd)).rejects.toMatchObject({
      code: "capability-unavailable",
      cause: { message: operation + " failed", errno },
    });
  });
  it("rejects a zero containing-subvolume identity", async () => {
    kernel.subvolume = 0;
    await expect(readDurableFilesystemIdentity(fd)).rejects.toMatchObject({
      code: "capability-unavailable",
      cause: { message: "Btrfs returned an invalid durable filesystem identity" },
    });
  });
  it("refuses a closed positive descriptor", async () => {
    const closed = openSync("/dev/null", "r");
    closeSync(closed);
    await expect(readDurableFilesystemIdentity(closed)).rejects.toMatchObject({
      code: "capability-unavailable",
      cause: { code: "EBADF" },
    });
    expect(spawn).not.toHaveBeenCalled();
  });
  it("refuses a failed helper process", async () => {
    kernel.failChild = true;
    await expect(readDurableFilesystemIdentity(fd)).rejects.toMatchObject({
      code: "capability-unavailable",
      cause: { message: "Btrfs descriptor probe failed" },
    });
  });
  it("rejects invalid descriptors through the public capability boundary", async () => {
    await expect(readDurableFilesystemIdentity(-1)).rejects.toMatchObject({
      code: "capability-unavailable",
    });
    expect(spawn).not.toHaveBeenCalled();
  });
});

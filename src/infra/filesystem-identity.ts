import { spawn } from "node:child_process";
import { fstatSync } from "node:fs";

export type DurableFilesystemIdentity = Readonly<{
  version: 1;
  filesystem: "btrfs";
  filesystemId: string;
  subvolumeId: string;
}>;

function capabilityError(message: string, cause?: unknown): Error {
  return Object.assign(new Error(message, { cause }), { code: "capability-unavailable" });
}

// Child fd 3 is a duplicate of the held
// descriptor, never a path lookup. Do not load site or caller-provided modules.
const probe = `
import fcntl, uuid
fs = bytearray(1024)
ino = bytearray(4096)
ino[8:16] = (256).to_bytes(8, "little")
operation = "BTRFS_IOC_FS_INFO"
try:
    fcntl.ioctl(3, 0x8400941f, fs, True)
    operation = "BTRFS_IOC_INO_LOOKUP"
    fcntl.ioctl(3, 0xd0009412, ino, True)
except OSError as error:
    print(operation, error.errno)
else:
    print(uuid.UUID(bytes=bytes(fs[16:32])), int.from_bytes(ino[:8], "little"))
`;

function probeDescriptor(descriptor: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/python3", ["-I", "-S", "-c", probe], {
      stdio: ["ignore", "pipe", "ignore", descriptor],
      env: {},
      timeout: 5000,
      killSignal: "SIGKILL",
    });
    let result = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      result += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolve(result.trim());
      } else {
        reject(new Error("Btrfs descriptor probe failed"));
      }
    });
  });
}

export async function readDurableFilesystemIdentity(
  descriptor: number,
): Promise<DurableFilesystemIdentity> {
  if (
    process.platform !== "linux" ||
    !Number.isInteger(descriptor) ||
    descriptor < 0 ||
    descriptor > 0x7fffffff
  ) {
    throw capabilityError("Durable Btrfs filesystem identity is unavailable.");
  }
  try {
    // Reject closed fds before spawn can reuse their numbers for its own pipes.
    fstatSync(descriptor);
    const result = await probeDescriptor(descriptor);
    const failure = /^(BTRFS_IOC_FS_INFO|BTRFS_IOC_INO_LOOKUP) ([0-9]+)$/u.exec(result);
    if (failure) {
      throw Object.assign(new Error(failure[1] + " failed"), { errno: Number(failure[2]) });
    }
    const [filesystemId, subvolumeId, ...rest] = result.split(" ");
    if (
      !filesystemId ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(filesystemId) ||
      !subvolumeId ||
      !/^[1-9][0-9]{0,19}$/u.test(subvolumeId) ||
      rest.length
    ) {
      throw new Error("Btrfs returned an invalid durable filesystem identity");
    }
    return Object.freeze({ version: 1, filesystem: "btrfs", filesystemId, subvolumeId });
  } catch (error) {
    throw capabilityError("Durable Btrfs filesystem identity is unavailable.", error);
  }
}

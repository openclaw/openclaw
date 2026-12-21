import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isPidAlive } from "../shared/pid-alive.js";

const log = createSubsystemLogger("gateway/state-integrity");
const progressIntervalMs = 5_000;
const gigabyte = 1_000_000_000;
const linuxCacheAdvice = String.raw`
import ctypes, mmap, os, sys, time

libc = ctypes.CDLL(None, use_errno=True)
libc.mincore.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p)
page_size = mmap.PAGESIZE
pages_per_range = 8 * 1024 * 1024 // page_size

class FileCache:
    def __init__(self, fd, size):
        self.fd = fd
        self.size = size
        self.mapping = mmap.mmap(fd, size, flags=mmap.MAP_PRIVATE)
        self.address = ctypes.addressof(ctypes.c_char.from_buffer(self.mapping))
        page_count = (size + page_size - 1) // page_size
        self.vector = ctypes.create_string_buffer(page_count)
        initial = self.residency()
        self.pending = []
        for start in range(0, page_count, pages_per_range):
            end = min(start + pages_per_range, page_count)
            if initial.find(b'\x01', start, end) == -1:
                self.pending.append((start, end))
        self.ready = []

    def residency(self):
        if libc.mincore(self.address, self.size, self.vector) != 0:
            raise OSError(ctypes.get_errno(), 'mincore')
        return self.vector.raw

    def advance(self):
        for start, end in self.ready:
            os.posix_fadvise(self.fd, start * page_size, (end - start) * page_size,
                             os.POSIX_FADV_DONTNEED)
        self.ready = []
        if not self.pending:
            return
        resident = self.residency()
        pending = []
        for start, end in self.pending:
            target = self.ready if resident.find(b'\x00', start, end) == -1 else pending
            target.append((start, end))
        self.pending = pending

def storage_bytes():
    with open('/proc/' + sys.argv[1] + '/io') as stats:
        return next(int(line.split()[1]) for line in stats if line.startswith('read_bytes:'))

last = storage_bytes()
files = []
for fd in map(int, sys.argv[2:]):
    size = os.fstat(fd).st_size
    if size:
        files.append(FileCache(fd, size))
while any(file.ready or file.pending for file in files):
    time.sleep(0.2)
    current = storage_bytes()
    if current - last >= 128 * 1024 * 1024:
        last = current
        for file in files:
            file.advance()
`;

type Progress = { totalBytes: number; readBytes?: number };

export function readStateDatabaseCheckSize(pathname: string): number {
  return (
    (fs.statSync(pathname, { throwIfNoEntry: false })?.size ?? 0) +
    (fs.statSync(`${pathname}-wal`, { throwIfNoEntry: false })?.size ?? 0)
  );
}

function stateKey(pathname: string): string {
  const realPath = fs.realpathSync.native(pathname);
  return createHash("sha256").update(realPath).digest("hex").slice(0, 16);
}

export function formatStateDatabaseCheck({ totalBytes, readBytes }: Progress): string {
  const digits = totalBytes < gigabyte / 10 ? 3 : 1;
  const total = (totalBytes / gigabyte).toFixed(digits);
  if (readBytes === undefined) {
    return `Checking state database (${total} GB)`;
  }
  const read = (readBytes / gigabyte).toFixed(digits);
  return readBytes < totalBytes
    ? `Checking state database, about ${read} of ${total} GB read`
    : `Checking state database (${total} GB, about ${read} GB read so far)`;
}

function readLinuxProcessBytes(pid: number): number | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  try {
    const count = /^rchar: (\d+)$/mu.exec(fs.readFileSync(`/proc/${pid}/io`, "utf8"))?.[1];
    return count === undefined ? undefined : Number(count);
  } catch {
    return undefined;
  }
}

function startCacheDiscard(
  pathname: string,
  workerPid: number,
): ReturnType<typeof spawn> | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  const python = ["/usr/bin/python3", "/bin/python3"].find(fs.existsSync);
  if (!python) {
    return undefined;
  }
  const flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW;
  const descriptors: number[] = [];
  try {
    for (const file of [pathname, `${pathname}-wal`]) {
      let fd: number | undefined;
      try {
        fd = fs.openSync(file, flags);
        if (fs.fstatSync(fd).isFile()) {
          descriptors.push(fd);
          continue;
        }
      } catch {}
      if (fd !== undefined) {
        fs.closeSync(fd);
      }
    }
    if (descriptors.length === 0) {
      return undefined;
    }
    const child = spawn(
      python,
      [
        "-I",
        "-c",
        linuxCacheAdvice,
        String(workerPid),
        ...descriptors.map((_, i) => String(i + 3)),
      ],
      { stdio: ["ignore", "ignore", "ignore", ...descriptors] },
    );
    child.on("error", () => {});
    child.unref();
    return child;
  } finally {
    for (const fd of descriptors) {
      fs.closeSync(fd);
    }
  }
}

export function startStateDatabaseCheck(pathname: string, workerPid: number): () => void {
  let totalBytes: number;
  let database: string;
  try {
    totalBytes = readStateDatabaseCheckSize(pathname);
    database = stateKey(pathname);
  } catch {
    return () => {};
  }
  const baseline = readLinuxProcessBytes(workerPid);
  const progress: Progress = { totalBytes };
  let reported = false;
  const report = () => {
    const current = readLinuxProcessBytes(workerPid);
    if (current !== undefined && baseline !== undefined) {
      progress.readBytes = Math.max(0, current - baseline);
    }
    log.info(formatStateDatabaseCheck(progress), {
      stateDatabaseCheck: { database, workerPid, ...progress },
    });
    reported = true;
  };
  const timer = setInterval(report, progressIntervalMs);
  timer.unref();
  const cacheAdvice = startCacheDiscard(pathname, workerPid);
  return () => {
    clearInterval(timer);
    cacheAdvice?.kill();
    if (reported) {
      log.info("State database check finished", {
        stateDatabaseCheck: { database, finished: true },
      });
    }
  };
}

export async function readStateDatabaseCheckProgress(
  pathname: string,
): Promise<Progress | undefined> {
  let database: string;
  try {
    database = stateKey(pathname);
  } catch {
    return undefined;
  }
  const { readExistingConfiguredParsedLogTail } = await import("../logging/log-tail.js");
  const tail = await readExistingConfiguredParsedLogTail({
    limit: 32,
    maxBytes: 128_000,
    filter: (line) => line.subsystem === log.subsystem,
  }).catch(() => undefined);
  for (const line of tail?.lines.toReversed() ?? []) {
    const elapsed = Date.now() - Date.parse(line.time ?? "");
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > 3 * progressIntervalMs) {
      continue;
    }
    const raw = safeParseJsonRecord(line.raw);
    const meta = raw?.["1"];
    const check = isRecord(meta) ? meta.stateDatabaseCheck : undefined;
    if (isRecord(check) && check.database === database && check.finished === true) {
      return undefined;
    }
    if (
      isRecord(check) &&
      check.database === database &&
      typeof check.workerPid === "number" &&
      Number.isSafeInteger(check.workerPid) &&
      check.workerPid > 0 &&
      isPidAlive(check.workerPid) &&
      typeof check.totalBytes === "number" &&
      Number.isSafeInteger(check.totalBytes) &&
      check.totalBytes >= 0
    ) {
      const readBytes =
        typeof check.readBytes === "number" &&
        Number.isSafeInteger(check.readBytes) &&
        check.readBytes >= 0
          ? check.readBytes
          : undefined;
      return { totalBytes: check.totalBytes, ...(readBytes === undefined ? {} : { readBytes }) };
    }
  }
  return undefined;
}

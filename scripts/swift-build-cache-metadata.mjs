import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import { constants as osConstants, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getSystemErrorName } from "node:util";

const profiles = {
  macos: {
    cache: "apps/macos/.build",
    trees: [
      "apps/macos/Sources",
      "apps/macos/Tests",
      "apps/shared/OpenClawKit/Sources",
      "apps/shared/OpenClawMLXTTSProtocol/Sources",
      "apps/swabble/Sources",
      "apps/macos/.build/checkouts",
    ],
    files: [
      "apps/macos/Package.swift",
      "apps/macos/Package.resolved",
      "apps/shared/OpenClawKit/Package.swift",
      "apps/swabble/Package.swift",
      "apps/shared/OpenClawMLXTTSProtocol/Package.swift",
      "apps/shared/OpenClawKit/Tests/OpenClawKitTests/GatewayTLSStoreFixture.swift",
      "apps/shared/OpenClawKit/Tests/OpenClawKitTests/NativeGatewayWebSocketFixture.swift",
    ],
  },
  ios: {
    cache: "apps/ios/build",
    trees: [
      "apps/ios/Sources",
      "apps/ios/Tests",
      "apps/ios/ShareExtension",
      "apps/ios/ActivityWidget",
      "apps/ios/WatchApp/Sources",
      "apps/shared/OpenClawKit/Sources",
      "apps/shared/OpenClawKit/Plugins",
      "apps/swabble/Sources",
    ],
    files: [
      "apps/shared/OpenClawKit/Package.swift",
      "apps/swabble/Package.swift",
      "apps/macos/Tests/OpenClawIPCTests/AsyncTestGate.swift",
      "apps/macos/Tests/OpenClawIPCTests/DashboardHTTPFixture.swift",
      "apps/macos/Tests/OpenClawIPCTests/GatewayWebSocketTestSupport.swift",
      "apps/macos/Tests/OpenClawIPCTests/TestWait.swift",
      "apps/shared/OpenClawKit/Tests/OpenClawKitTests/NativeGatewayWebSocketFixture.swift",
      "apps/shared/OpenClawKit/Tests/OpenClawKitTests/ChatMermaidRenderModelTests.swift",
      "apps/shared/OpenClawKit/Tests/OpenClawKitTests/ChatSelectableTextViewTests.swift",
      "apps/shared/OpenClawKit/Tests/OpenClawKitTests/ChatPasteboardTests.swift",
    ],
  },
};

const metadataName = Buffer.from("ci-input-metadata.json");
const maxMetadataBytes = 16 * 1024 * 1024;
const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_CREAT, O_EXCL, O_WRONLY } = fs.constants;
const { EACCES, ENOENT, ENOTDIR } = osConstants.errno;
const directoryFlags = O_RDONLY | O_DIRECTORY;
const inputFlags = O_RDONLY | O_NONBLOCK;

function loadPosix() {
  // Node has no dirfd-relative traversal and its futimes takes fractional seconds.
  // The runner stages executable Swift tools in RUNNER_TEMP. Compile the POSIX
  // binding there too, outside the restored cache, with the selected Node headers.
  const directory = fs.mkdtempSync(
    path.join(process.env.RUNNER_TEMP || tmpdir(), "swift-build-cache-"),
  );
  try {
    const binary = path.join(directory, "posix.node");
    const headers = path.resolve(fs.realpathSync(process.execPath), "../../include/node");
    const source = fileURLToPath(new URL("./lib/swift-build-cache-posix.c", import.meta.url));
    const link =
      process.platform === "darwin"
        ? ["-bundle", "-undefined", "dynamic_lookup"]
        : ["-shared", "-fPIC"];
    execFileSync("cc", [...link, "-I", headers, source, "-o", binary], { stdio: "inherit" });
    return createRequire(import.meta.url)(binary);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function withFd(fd, callback) {
  try {
    return callback(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function isMissingPath(error) {
  return error.errno === -ENOENT || error.errno === -ENOTDIR;
}

function openRelative(posix, root, relative, flags) {
  const parts = relative.split("/");
  function openFrom(directory, index) {
    const name = Buffer.from(parts[index]);
    if (index === parts.length - 1) {
      return posix.openAt(directory, name, flags);
    }
    return withFd(posix.openAt(directory, name, directoryFlags), (child) =>
      openFrom(child, index + 1),
    );
  }
  return openFrom(root, 0);
}

// The v1 Python writer used surrogateescape for names outside UTF-8. Keep the bytes
// for openat and preserve its JSON keys even when several names would decode to U+FFFD.
function metadataKey(bytes) {
  const decoded = bytes.toString("utf8");
  if (!decoded.includes("\ufffd") || Buffer.from(decoded).equals(bytes)) {
    return decoded;
  }
  let key = "";
  for (let index = 0; index < bytes.length;) {
    const lead = bytes[index];
    const width = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
    const sequence = bytes.subarray(index, index + width);
    const character = sequence.toString("utf8");
    if (Buffer.from(character).equals(sequence)) {
      key += character;
      index += sequence.length;
    } else {
      key += String.fromCharCode(0xdc00 + lead);
      index++;
    }
  }
  return key;
}

function visitInputs(posix, root, profile, visit) {
  function walk(directory, prefix) {
    let names;
    try {
      names = posix.readDirectory(directory);
    } catch (error) {
      if (error.errno !== -EACCES) {
        throw error;
      }
      return;
    }
    for (const name of names) {
      let fd;
      try {
        fd = posix.openAt(directory, name, inputFlags);
      } catch (error) {
        if (!error.errno) {
          throw error;
        }
        continue;
      }
      withFd(fd, () => {
        const relative = prefix + "/" + metadataKey(name);
        const stat = fs.fstatSync(fd, { bigint: true });
        if (stat.isDirectory()) {
          walk(fd, relative);
        } else {
          visit(fd, relative, stat);
        }
      });
    }
  }
  for (const tree of profile.trees) {
    let fd;
    try {
      fd = openRelative(posix, root, tree, directoryFlags);
    } catch (error) {
      if (!isMissingPath(error)) {
        throw error;
      }
      continue;
    }
    withFd(fd, () => walk(fd, tree));
  }
  for (const relative of profile.files) {
    let fd;
    try {
      fd = openRelative(posix, root, relative, inputFlags);
    } catch (error) {
      if (!error.errno) {
        throw error;
      }
      continue;
    }
    withFd(fd, () => visit(fd, relative, fs.fstatSync(fd, { bigint: true })));
  }
}

function readMetadata(posix, directory) {
  try {
    return withFd(posix.openAt(directory, metadataName, inputFlags), (fd) => {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxMetadataBytes) {
        return null;
      }
      const bytes = Buffer.allocUnsafe(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = fs.readSync(fd, bytes, offset, bytes.length - offset);
        if (!count) {
          return null;
        }
        offset += count;
      }
      if (fs.readSync(fd, Buffer.alloc(1)) !== 0) {
        return null;
      }
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const metadata = JSON.parse(text, (key, value, context) => {
        if (key !== "version" && key !== "mode" && key !== "mtime_ns") {
          return value;
        }
        if (typeof value !== "number" || !/^-?\d+$/.test(context.source)) {
          return null;
        }
        if (key !== "mtime_ns") {
          return value;
        }
        // The format admits [0, 2^63). Avoid converting unbounded cache integers.
        return context.source.length <= 19 ? BigInt(context.source) : null;
      });
      if (
        metadata?.version === 1 &&
        metadata.files &&
        typeof metadata.files === "object" &&
        !Array.isArray(metadata.files)
      ) {
        return metadata.files;
      }
      return null;
    });
  } catch (error) {
    if (
      !error.errno &&
      !error.code &&
      !(error instanceof SyntaxError) &&
      !(error instanceof RangeError)
    ) {
      throw error;
    }
    return null;
  }
}

function writeMetadata(posix, directory, files) {
  const temporary = Buffer.from("." + metadataName.toString() + "-" + randomUUID());
  const fd = posix.openAt(directory, temporary, O_WRONLY | O_CREAT | O_EXCL);
  try {
    withFd(fd, () => {
      const sorted = Object.fromEntries(
        [...files].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
      fs.writeFileSync(
        fd,
        JSON.stringify({ version: 1, files: sorted }, (_key, value) =>
          typeof value === "bigint" ? JSON.rawJSON(value.toString()) : value,
        ) + "\n",
      );
    });
    posix.finishTemporary(directory, temporary, metadataName);
  } catch (error) {
    posix.finishTemporary(directory, temporary);
    throw error;
  }
}

const identityFields = ["dev", "ino", "mode", "nlink", "size", "mtimeNs", "ctimeNs"];

function processInputs(posix, root, directory, mode, profile) {
  const restoring = mode === "restore";
  const recorded = restoring ? readMetadata(posix, directory) : undefined;
  if (restoring && (!recorded || !Object.keys(recorded).length)) {
    console.log("[swift-build-cache] restore: no valid input metadata");
    return;
  }
  const files = new Map();
  let count = 0;
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  visitInputs(posix, root, profile, (fd, relative, before) => {
    if (!before.isFile() || before.nlink !== 1n) {
      return;
    }
    const fileMode = Number(before.mode & 0o7777n);
    const expected = recorded?.[relative];
    if (
      restoring &&
      (typeof expected?.sha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(expected.sha256) ||
        !Number.isInteger(expected.mode) ||
        expected.mode < 0 ||
        expected.mode > 0o7777 ||
        typeof expected.mtime_ns !== "bigint" ||
        expected.mtime_ns < 0n ||
        expected.mtime_ns >= 2n ** 63n)
    ) {
      return;
    }
    const digest = createHash("sha256");
    let read;
    while ((read = fs.readSync(fd, buffer)) > 0) {
      digest.update(buffer.subarray(0, read));
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (identityFields.some((field) => before[field] !== after[field])) {
      throw new Error("Swift cache input changed while hashing: " + relative);
    }
    const sha256 = digest.digest("hex");
    if (restoring) {
      if (expected.sha256 !== sha256 || expected.mode !== fileMode) {
        return;
      }
      posix.restoreTime(fd, expected.mtime_ns);
    } else {
      files.set(relative, { mode: fileMode, mtime_ns: before.mtimeNs, sha256 });
    }
    count++;
  });
  if (!restoring) {
    writeMetadata(posix, directory, files);
  }
  console.log("[swift-build-cache] " + mode + ": " + count + " verified input timestamps");
}

function knownRestoreMiss(cache) {
  const options = { throwIfNoEntry: false };
  try {
    if (fs.lstatSync(path.join(cache, metadataName.toString()), options)) {
      return null;
    }
    return fs.lstatSync(cache, options)?.isDirectory()
      ? "no valid input metadata"
      : "no build-cache metadata";
  } catch {
    return null;
  }
}

function run() {
  const [mode, name = "macos"] = process.argv.slice(2);
  if (
    process.argv.length > 4 ||
    !["record", "restore"].includes(mode) ||
    !Object.hasOwn(profiles, name)
  ) {
    throw new Error("Usage: swift-build-cache-metadata.mjs <record|restore> [macos|ios]");
  }
  const profile = profiles[name];
  const miss = mode === "restore" && knownRestoreMiss(profile.cache);
  if (miss) {
    console.log("[swift-build-cache] restore: " + miss);
    return;
  }
  const posix = loadPosix();
  withFd(fs.openSync(".", directoryFlags | O_NOFOLLOW), (root) => {
    let directory;
    try {
      directory = openRelative(posix, root, profile.cache, directoryFlags);
    } catch (error) {
      if (mode !== "restore" || !isMissingPath(error)) {
        throw error;
      }
      console.log("[swift-build-cache] restore: no build-cache metadata");
      return;
    }
    withFd(directory, () => processInputs(posix, root, directory, mode, profile));
  });
}

try {
  run();
} catch (error) {
  if (error.errno < 0 && !error.code) {
    error.code = getSystemErrorName(error.errno);
  }
  console.error(error);
  console.error("[swift-build-cache] FAILED (exit 1)");
  process.exitCode = 1;
}

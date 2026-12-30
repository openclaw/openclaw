import fs from "node:fs/promises";
import * as moduleBuiltin from "node:module";

const originalOpen = fs.open.bind(fs);
const originalReaddir = fs.readdir.bind(fs);

fs.open = (target, ...args) =>
  String(target) === "/proc/pressure/io" || String(target).startsWith("/sys/fs/btrfs")
    ? Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
    : originalOpen(target, ...args);

fs.readdir = (target, ...args) =>
  String(target) === "/sys/fs/btrfs" ? Promise.resolve([]) : originalReaddir(target, ...args);

moduleBuiltin.syncBuiltinESMExports?.();

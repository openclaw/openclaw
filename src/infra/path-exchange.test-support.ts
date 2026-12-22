import fs from "node:fs";

export const expectedPathExchangeRoute: string | null =
  process.platform !== "darwin" && process.platform !== "linux"
    ? null
    : process.allowedNodeEnvironmentFlags.has("--experimental-ffi")
      ? "node:ffi"
      : process.platform === "darwin"
        ? "osascript"
        : fs.existsSync("/usr/bin/perl") && (process.arch === "x64" || process.arch === "arm64")
          ? "perl"
          : null;

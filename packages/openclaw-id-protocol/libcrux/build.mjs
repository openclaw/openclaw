import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { libcruxSha256 } from "../src/v2/libcrux-pin.ts";

const cwd = import.meta.dirname;
const target = "wasm32-unknown-unknown";
const compiler = execFileSync("rustc", ["-V"], { cwd, encoding: "utf8" }).trim();
if (compiler !== "rustc 1.99.1 (58cf8f9c3 2026-10-13)") {
  throw new Error(`Unexpected compiler: ${compiler}`);
}

const metadata = JSON.parse(
  execFileSync(
    "cargo",
    ["metadata", "--frozen", "--format-version=1", "--filter-platform", target],
    { cwd, encoding: "utf8" },
  ),
);
const libcrux = metadata.packages.find((pkg) => pkg.name === "libcrux-ml-dsa");
const registry = dirname(dirname(libcrux.manifest_path));
const targetDir = mkdtempSync(join(tmpdir(), "openclaw-libcrux-"));
try {
  execFileSync(
    "cargo",
    ["build", "--frozen", "--release", "--target", target, "--target-dir", targetDir],
    {
      cwd,
      stdio: "inherit",
      env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: `--remap-path-prefix=${registry}=/crates` },
    },
  );
  const bytes = readFileSync(join(targetDir, target, "release", "loader_ml_dsa.wasm"));
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== libcruxSha256) {
    throw new Error(`Unexpected Libcrux Wasm SHA-256: ${digest}`);
  }
  writeFileSync(join(cwd, "ml-dsa-87.wasm"), bytes);
  console.log(`Built ml-dsa-87.wasm (${bytes.length} bytes, SHA-256 ${digest})`);
} finally {
  rmSync(targetDir, { recursive: true, force: true });
}

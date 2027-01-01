import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { loadavg } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { parse } from "yaml";
import { runManagedCommand } from "../lib/managed-child-process.mts";

const { values } = parseArgs({ options: { full: { type: "boolean", default: false } } });
const action = parse(readFileSync(".github/actions/setup-ripgrep/action.yml", "utf8"));
mkdirSync(".local", { recursive: true });
const root = mkdtempSync(path.resolve(".local/ripgrep-download-"));
const directory = "ripgrep-15.2.0-x86_64-unknown-linux-musl";
let requests = 0;
const server = createServer((_request, response) => {
  if (++requests > 1) {
    response.end(readFileSync(path.join(root, "payload.tar.gz")));
  }
});
try {
  mkdirSync(path.join(root, directory));
  writeFileSync(path.join(root, directory, "rg"), '#!/bin/sh\necho "ripgrep fixture"\n', {
    mode: 0o755,
  });
  assert.equal(
    await runManagedCommand({
      bin: "tar",
      args: ["-czf", path.join(root, "payload.tar.gz"), "-C", root, directory],
    }),
    0,
  );
  const checksum = createHash("sha256")
    .update(readFileSync(path.join(root, "payload.tar.gz")))
    .digest("hex");
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "rg"), '#!/bin/sh\necho "ripgrep old fixture"\n', {
    mode: 0o755,
  });
  if (process.platform === "darwin") {
    writeFileSync(path.join(bin, "sha256sum"), "#!/bin/sh\nexec /usr/bin/shasum -a 256 -c\n", {
      mode: 0o755,
    });
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  let script: string = action.runs.steps[0].run
    .replace(/checksum=[a-f0-9]{64}/gu, `checksum=${checksum}`)
    .replace(
      "https://github.com/BurntSushi/ripgrep/releases/download/",
      `http://127.0.0.1:${address.port}/`,
    );
  if (values.full) {
    script = script.replace("--speed-limit 1 --speed-time 15", "");
  }
  const started = performance.now();
  const status = await runManagedCommand({
    bin: "/bin/bash",
    args: ["-euo", "pipefail", "-c", script],
    cwd: root,
    timeoutMs: 150_000,
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      CURL_HOME: root,
      NO_PROXY: "127.0.0.1",
      no_proxy: "127.0.0.1",
      RUNNER_OS: "Linux",
      RUNNER_ARCH: "X64",
      RUNNER_TEMP: root,
      GITHUB_PATH: path.join(root, "github-path"),
    },
  });
  assert.equal(status, 0);
  assert.equal(requests, 2);
  assert(readFileSync(path.join(root, "github-path"), "utf8").trim());
  console.log(
    JSON.stringify({
      mode: values.full ? "full" : "stall-aware",
      requests,
      wallMs: performance.now() - started,
      load: loadavg(),
    }),
  );
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  rmSync(root, { recursive: true, force: true });
}

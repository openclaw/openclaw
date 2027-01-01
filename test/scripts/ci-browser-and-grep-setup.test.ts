import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, describe, expect } from "vitest";
import { parse } from "yaml";
import { reserveTestPortListener } from "../../src/test-utils/port-claims.js";
import { createCommandTest } from "../helpers/command-fixture.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const it = createCommandTest();
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const ripgrep = parse(readFileSync(".github/actions/setup-ripgrep/action.yml", "utf8"));
const browser = parse(readFileSync(".github/actions/setup-playwright-chromium/action.yml", "utf8"));

it.each([
  ["ci", "security-fast", "Check main push ratchets and protocol additions", ".ci-harness"],
  [
    "openclaw-npm-preflight",
    "check_openclaw_npm_stage",
    "Check source, test types, and architecture",
    ".release-harness",
  ],
])("provisions ripgrep before %s database inventory", (workflow, job, check, harness) => {
  const steps = parse(readFileSync(`.github/workflows/${workflow}.yml`, "utf8")).jobs[job].steps;
  const install = steps.findIndex(
    (step: { uses?: string }) => step.uses === `./${harness}/.github/actions/setup-ripgrep`,
  );
  expect(install).toBeGreaterThanOrEqual(0);
  expect(install).toBeLessThan(steps.findIndex((step: { name?: string }) => step.name === check));
  if (harness === ".release-harness") {
    const checkout = steps.find(
      (step: { with?: { path?: string } }) => step.with?.path === harness,
    );
    expect(checkout.with["sparse-checkout"].split(/\s+/u)).toContain(
      ".github/actions/setup-ripgrep",
    );
  }
});

describe.skipIf(process.platform === "win32")("CI browser and grep setup", () => {
  it.for([
    ["recovers after a refused download", 1, false, 2, 0, false],
    ["recovers after a stalled download", 0, false, 2, 0, true],
    ["bounds persistent download refusals", 4, false, 4, 22, false],
    ["rejects a corrupt downloaded archive", 0, true, 1, 1, false],
  ] as const)(
    "%s with real curl",
    async ([, failures, corrupt, attempts, status, stalled], { command, signal }) => {
      await command.lifetime.run(async () => {
        const root = command.createTempDir("openclaw-ripgrep-retry-");
        const directory = "ripgrep-15.2.0-x86_64-unknown-linux-musl";
        mkdirSync(path.join(root, directory));
        writeFileSync(
          path.join(root, directory, "rg"),
          '#!/bin/sh\necho "ripgrep 15.2.0 (retry fixture)"\n',
          { mode: 0o755 },
        );
        const archive = path.join(root, "valid.tar.gz");
        const packed = await command.run("tar", ["-czf", archive, "-C", root, directory]);
        expect(packed.status, packed.stderr).toBe(0);
        const payload = readFileSync(archive);
        const checksum = createHash("sha256").update(payload).digest("hex");
        const bin = path.join(root, "bin");
        mkdirSync(bin);
        writeFileSync(path.join(bin, "rg"), '#!/bin/sh\necho "ripgrep 14.1.1 (fixture)"\n', {
          mode: 0o755,
        });
        if (process.platform === "darwin") {
          writeFileSync(
            path.join(bin, "sha256sum"),
            "#!/bin/sh\nexec /usr/bin/shasum -a 256 -c\n",
            {
              mode: 0o755,
            },
          );
        }
        const githubPath = path.join(root, "github-path");
        writeFileSync(githubPath, "");
        let requests = 0;
        const server = await reserveTestPortListener({
          offsets: [0],
          signal,
          createListener: () =>
            createServer((_request, response) => {
              requests += 1;
              if (stalled && requests === 1) {
                return;
              }
              const refused = requests <= failures;
              response
                .writeHead(refused ? 403 : 200)
                .end(refused ? "denied" : corrupt ? "corrupt" : payload);
            }),
        });
        try {
          const script = ripgrep.runs.steps[0].run
            .replace("--speed-time 15", "--speed-time 1")
            .replace(/checksum=[a-f0-9]{64}/gu, `checksum=${checksum}`)
            .replace(
              "https://github.com/BurntSushi/ripgrep/releases/download/",
              `http://127.0.0.1:${server.claim.port}/`,
            );
          const result = await command.run("/bin/bash", ["-euo", "pipefail", "-c", script], {
            cwd: root,
            timeout: stalled ? 4_000 : undefined,
            env: {
              ...process.env,
              PATH: `${bin}${path.delimiter}${process.env.PATH}`,
              CURL_HOME: root,
              NO_PROXY: "127.0.0.1",
              no_proxy: "127.0.0.1",
              RUNNER_OS: "Linux",
              RUNNER_ARCH: "X64",
              RUNNER_TEMP: root,
              GITHUB_PATH: githubPath,
            },
          });
          expect(result.status, result.stderr).toBe(status);
          expect(requests).toBe(attempts);
          expect(readFileSync(githubPath, "utf8") !== "").toBe(status === 0);
          if (status === 0) {
            expect(result.stdout).toContain("ripgrep 15.2.0 (retry fixture)");
          }
          if (corrupt) {
            expect(result.stdout + result.stderr).toContain("FAILED");
          }
        } finally {
          server.listener.closeAllConnections();
          try {
            await server.releaseListener();
          } finally {
            await server.claim.release();
          }
        }
      });
    },
  );

  it.each(["15.2.0", "14.1.1", undefined])("checks runner rg %s against the CI pin", (version) => {
    const root = tempDirs.make("openclaw-grep-setup-");
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    const githubPath = path.join(root, "github-path");
    writeFileSync(githubPath, "");
    for (const command of ["mktemp", "tar"]) {
      const location = spawnSync("/bin/bash", ["-c", `command -v ${command}`], {
        encoding: "utf8",
      }).stdout.trim();
      symlinkSync(location, path.join(bin, command));
    }
    if (process.platform === "darwin") {
      writeFileSync(path.join(bin, "sha256sum"), "#!/bin/bash\nexec /usr/bin/shasum -a 256 -c\n", {
        mode: 0o755,
      });
    } else {
      const checksumTool = spawnSync("/bin/bash", ["-c", "command -v sha256sum"], {
        encoding: "utf8",
      }).stdout.trim();
      symlinkSync(checksumTool, path.join(bin, "sha256sum"));
    }
    writeFileSync(
      path.join(bin, "curl"),
      '#!/bin/bash\nwhile [[ "$1" != "--output" ]]; do shift; done\nshift\nprintf corrupt > "$1"\n',
      { mode: 0o755 },
    );
    if (version) {
      writeFileSync(
        path.join(bin, "rg"),
        `#!/bin/bash\necho 'ripgrep ${version} (rev fixture)'\n`,
        {
          mode: 0o755,
        },
      );
    }
    const result = spawnSync("/bin/bash", ["-euo", "pipefail", "-c", ripgrep.runs.steps[0].run], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: bin,
        RUNNER_OS: "Linux",
        RUNNER_ARCH: "X64",
        RUNNER_TEMP: root,
        GITHUB_PATH: githubPath,
      },
    });
    if (version === "15.2.0") {
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("ripgrep 15.2.0 (rev fixture)");
    } else {
      expect(result.status).not.toBe(0);
      expect(result.stdout + result.stderr).toContain("FAILED");
    }
    expect(readFileSync(githubPath, "utf8")).toBe("");
  });

  it.each(["X64", "ARM64"])("keys Chromium by installed target version and %s", (arch) => {
    const root = tempDirs.make("openclaw-browser-cache-");
    const packageDir = path.join(root, "ui/node_modules/playwright");
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(path.join(root, "ui/package.json"), '{"devDependencies":{"playwright":"*"}}');
    writeFileSync(path.join(packageDir, "package.json"), '{"version":"1.62.1"}');
    const output = path.join(root, "github-output");
    const result = spawnSync("/bin/bash", ["-euo", "pipefail", "-c", browser.runs.steps[0].run], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        CACHE_MODE: "restore",
        RUNNER_OS: "Linux",
        RUNNER_ARCH: arch,
        GITHUB_OUTPUT: output,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(output, "utf8")).toBe(`key=Linux-${arch}-playwright-chromium-1.62.1\n`);
  });
});

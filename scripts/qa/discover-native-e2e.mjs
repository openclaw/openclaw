import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { discoverNativeE2eFiles } from "../../test/vitest/vitest.native-e2e-paths.mjs";

function main() {
  const { values } = parseArgs({
    options: {
      e2e: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      json: { type: "boolean" },
      "repo-root": { type: "string" },
      surface: { type: "string" },
    },
  });
  if (values.help) {
    process.stdout.write(
      "Usage: openclaw qa discover --e2e [--surface <name>] [--repo-root <path>] [--json]\n",
    );
    return;
  }
  if (!values.e2e) {
    throw new Error("Specify --e2e to discover native E2E tests.");
  }
  const localGitKeys = execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" });
  for (const key of localGitKeys.trim().split(/\r?\n/u)) {
    delete process.env[key];
  }
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: values["repo-root"] ?? process.cwd(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).replace(process.platform === "win32" ? /\r?\n$/u : /\n$/u, "");
  const surface = values.surface?.trim().toLowerCase();
  const files = discoverNativeE2eFiles(root).filter(
    ({ file }) => !surface || file.toLowerCase().includes(surface),
  );
  process.stdout.write(
    values.json
      ? JSON.stringify(files, null, 2) + "\n"
      : files.map(({ runner, file }) => runner + "\t" + file + "\n").join(""),
  );
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}

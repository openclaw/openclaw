import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hasUnjoinedWork, runManagedCommand } from "../../../scripts/lib/managed-child-process.mts";

const [expected, git] = process.argv.slice(2);
const shaPattern = /^[0-9a-f]{40}$/u;
const installScript = fileURLToPath(new URL("./install-dependencies.sh", import.meta.url));

async function installAndVerify(): Promise<number> {
  if (
    process.platform !== "linux" ||
    !shaPattern.test(expected ?? "") ||
    !git ||
    !isAbsolute(git)
  ) {
    throw new Error(
      "Verified installs require Linux, a full expected SHA and an absolute Git path.",
    );
  }
  const cwd = process.cwd();
  const options = { cwd, requireProcessTreeExit: true, waitForCleanupRelease: true };
  const status = await runManagedCommand({
    ...options,
    bin: "/bin/bash",
    args: [installScript],
  });
  if (status !== 0) {
    return status;
  }
  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_DIR: join(cwd, ".git"),
    GIT_WORK_TREE: cwd,
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const name of [
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  ]) {
    delete gitEnv[name];
  }
  let head = "";
  const gitStatus = await runManagedCommand({
    ...options,
    bin: git,
    args: ["--no-lazy-fetch", "show-ref", "--head", "--verify", "--hash", "HEAD"],
    env: gitEnv,
    stdio: ["ignore", "pipe", "inherit"],
    onReady(child) {
      child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        head = (head + chunk).slice(0, 42);
      });
    },
  });
  if (gitStatus !== 0) {
    return gitStatus;
  }
  if (head !== `${expected}\n`) {
    console.error(
      "The checkout after pnpm install differs from the expected commit. Check the checkout ref and install lifecycle scripts before retrying.",
    );
    return 1;
  }
  return 0;
}

try {
  process.exitCode = await installAndVerify();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Verified install failed.");
  process.exitCode = hasUnjoinedWork(error) ? 125 : 1;
}

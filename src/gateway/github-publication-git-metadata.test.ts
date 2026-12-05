import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BufferedCommandResult } from "../process/exec.js";
import {
  GitHubPublicationGitVersionError,
  resolveGitHubPublicationFailure,
} from "./github-publication-failure.js";
import { assertGitHubPublicationIndexHasNoFilters } from "./github-publication-git-metadata.js";

const EXIT = "exit" as const;

function result(
  code: number,
  stdout = "",
  stderr = "",
  termination: BufferedCommandResult["termination"] = EXIT,
): Pick<BufferedCommandResult, "code" | "stdout" | "stderr" | "termination" | "error"> {
  return {
    code,
    stdout: Buffer.from(stdout),
    stderr: Buffer.from(stderr),
    termination,
    error: undefined,
  };
}

// Git 2.42 added GIT_ATTR_GLOBAL and GIT_ATTR_SYSTEM. Older Git answers an
// unknown variable with the usage text and exit 129.
const OLDER_GIT_PROBE = result(129, "", "usage: git var (-l | <variable>)\n");
const DISABLED_PROBE = result(1);

function runner(
  probes: Record<string, ReturnType<typeof result>>,
  options: { infoAttributes: string; execPath: string; attributesFile?: string },
) {
  const calls: string[][] = [];
  const run = async (argv: string[]) => {
    calls.push(argv);
    const command = argv.join(" ");
    if (command === "git var GIT_ATTR_GLOBAL" || command === "git var GIT_ATTR_SYSTEM") {
      return probes[command] ?? DISABLED_PROBE;
    }
    if (command === "git rev-parse --git-path info/attributes") {
      return result(0, `${options.infoAttributes}\n`);
    }
    if (command === "git --exec-path") {
      return result(0, `${options.execPath}\n`);
    }
    if (command === "git config --path --get core.attributesFile") {
      return options.attributesFile ? result(0, `${options.attributesFile}\n`) : result(1);
    }
    if (command.includes("ls-files")) {
      return result(0, "");
    }
    return result(1, "", "unexpected command\n");
  };
  return { run, calls };
}

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-publication-attributes-"));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("publication Git attribute verification", () => {
  it("reads the documented attribute paths when Git predates GIT_ATTR_GLOBAL", async () => {
    const prefix = path.join(root, "git-prefix");
    const configHome = path.join(root, "config-home");
    const globalFile = path.join(configHome, "git", "attributes");
    await fs.mkdir(path.dirname(globalFile), { recursive: true });
    await fs.mkdir(path.join(prefix, "etc"), { recursive: true });
    await fs.writeFile(globalFile, "*.txt text\n");

    const previousHome = process.env.HOME;
    const previousConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.HOME = path.join(root, "home");
    process.env.XDG_CONFIG_HOME = configHome;
    try {
      const { run, calls } = runner(
        {
          "git var GIT_ATTR_GLOBAL": OLDER_GIT_PROBE,
          "git var GIT_ATTR_SYSTEM": OLDER_GIT_PROBE,
        },
        {
          infoAttributes: path.join(root, "info-attributes"),
          execPath: path.join(prefix, "libexec", "git-core"),
        },
      );
      await expect(
        assertGitHubPublicationIndexHasNoFilters(root, "index", run, 1024),
      ).resolves.toBeUndefined();
      expect(calls).toContainEqual(["git", "--exec-path"]);
    } finally {
      process.env.HOME = previousHome;
      process.env.XDG_CONFIG_HOME = previousConfigHome;
    }
  });

  it("still rejects a clean filter in a global attributes file it had to locate itself", async () => {
    const configHome = path.join(root, "config-home");
    const globalFile = path.join(configHome, "git", "attributes");
    await fs.mkdir(path.dirname(globalFile), { recursive: true });
    await fs.writeFile(globalFile, "*.secret filter=redact\n");

    const previousConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = configHome;
    try {
      const { run } = runner(
        {
          "git var GIT_ATTR_GLOBAL": OLDER_GIT_PROBE,
          "git var GIT_ATTR_SYSTEM": OLDER_GIT_PROBE,
        },
        {
          infoAttributes: path.join(root, "info-attributes"),
          execPath: path.join(root, "git", "libexec", "git-core"),
        },
      );
      await expect(
        assertGitHubPublicationIndexHasNoFilters(root, "index", run, 1024),
      ).rejects.toThrow("unsupported Git clean filter");
    } finally {
      process.env.XDG_CONFIG_HOME = previousConfigHome;
    }
  });

  it("keeps failing a probe that is not the documented usage exit", async () => {
    const { run } = runner(
      {
        "git var GIT_ATTR_GLOBAL": result(129, "", "fatal: not a git repository\n"),
        "git var GIT_ATTR_SYSTEM": result(129, "", "fatal: not a git repository\n"),
      },
      {
        infoAttributes: path.join(root, "info-attributes"),
        execPath: path.join(root, "git", "libexec", "git-core"),
      },
    );
    await expect(
      assertGitHubPublicationIndexHasNoFilters(root, "index", run, 1024),
    ).rejects.toThrow("GitHub publication workspace attributes could not be verified.");
  });

  it("reads a configured core.attributesFile instead of the XDG default", async () => {
    const configured = path.join(root, "configured-attributes");
    await fs.writeFile(configured, "*.secret filter=redact\n");
    const { run, calls } = runner(
      {
        "git var GIT_ATTR_GLOBAL": OLDER_GIT_PROBE,
        "git var GIT_ATTR_SYSTEM": OLDER_GIT_PROBE,
      },
      {
        infoAttributes: path.join(root, "info-attributes"),
        execPath: path.join(root, "git", "libexec", "git-core"),
        attributesFile: configured,
      },
    );
    await expect(
      assertGitHubPublicationIndexHasNoFilters(root, "index", run, 1024),
    ).rejects.toThrow("unsupported Git clean filter");
    expect(calls).not.toContainEqual(["git", "--exec-path"]);
  });

  it("reports an unreadable Git installation as a dependency failure, not a workspace change", async () => {
    const { run } = runner(
      {
        "git var GIT_ATTR_GLOBAL": OLDER_GIT_PROBE,
        "git var GIT_ATTR_SYSTEM": OLDER_GIT_PROBE,
      },
      { infoAttributes: path.join(root, "info-attributes"), execPath: " " },
    );
    const error = await assertGitHubPublicationIndexHasNoFilters(root, "index", run, 1024).catch(
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(GitHubPublicationGitVersionError);
    expect(resolveGitHubPublicationFailure(error).code).toBe("unavailable");
  });
});

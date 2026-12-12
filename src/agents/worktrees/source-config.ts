import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hasErrnoCode } from "../../infra/errno.js";
import { executeGitCommand, gitNullConfigPath } from "../../infra/git-exec.js";
import { readGitConfigurationFile } from "../../infra/git-root.js";

export async function readWorktreeSourceConfigDependencies(
  metadata: { gitDir: string; commonDir: string },
  assertCurrent: () => void,
): Promise<{ paths: string[]; complete: boolean }> {
  const paths = new Set<string>();
  const nullConfig = gitNullConfigPath();
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
  );
  const env = {
    ...inherited,
    GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  };
  const run = (args: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}) =>
    executeGitCommand(os.tmpdir(), [`--git-dir=${nullConfig}`, ...args], {
      baseEnv: env,
      env: options.env ?? env,
      input: options.input,
      beforeRun: assertCurrent,
      timeoutMs: 10_000,
    });
  const included = async (input: string | undefined, commandEnv?: NodeJS.ProcessEnv) => {
    const result = await run(
      [
        "config",
        ...(input === undefined ? [] : ["--file", "-"]),
        "--no-includes",
        "--null",
        "--type=path",
        "--get-regexp",
        "^include(if\\..*)?\\.path$",
      ],
      { input, env: commandEnv },
    );
    if (result.code !== 0 && result.code !== 1) {
      throw new Error("Git config dependency inventory failed");
    }
    return result.stdout
      .split("\0")
      .filter(Boolean)
      .map((entry) => entry.slice(entry.indexOf("\n") + 1));
  };
  try {
    const pending = [
      path.join(metadata.commonDir, "config"),
      path.join(metadata.gitDir, "config.worktree"),
    ];
    const commandEnv = {
      ...inherited,
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) =>
          /^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/iu.test(key),
        ),
      ),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: nullConfig,
      GIT_CONFIG_SYSTEM: nullConfig,
    };
    for (const target of await included(undefined, commandEnv)) {
      if (!path.isAbsolute(target)) {
        throw new Error("Git config include path is unavailable");
      }
      pending.push(target);
    }
    for (const name of ["GIT_CONFIG_SYSTEM", "GIT_CONFIG_GLOBAL"]) {
      const result = await run(["var", name]);
      if (result.code === 129) {
        if (name === "GIT_CONFIG_GLOBAL") {
          pending.push(
            ...(env.GIT_CONFIG_GLOBAL !== undefined
              ? [env.GIT_CONFIG_GLOBAL]
              : [
                  path.join(os.homedir(), ".gitconfig"),
                  path.join(
                    inherited.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
                    "git",
                    "config",
                  ),
                ]),
          );
        } else {
          const location = await run(["config", "--system", "--edit"], {
            env: {
              ...env,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: nullConfig,
              GIT_EDITOR: "printf '%s\\n'",
            },
          });
          if (location.code !== 0 || !location.stdout.trim()) {
            throw new Error("Git system config location is unavailable");
          }
          pending.push(location.stdout.trimEnd());
        }
        continue;
      }
      if (result.code !== 0 && !(result.code === 1 && !result.stdout.trim())) {
        throw new Error("Git config locations are unavailable");
      }
      pending.push(...result.stdout.trimEnd().split("\n").filter(Boolean));
    }
    const administrations = await fs
      .readdir(path.join(metadata.commonDir, "worktrees"))
      .catch((error: unknown) => {
        if (!hasErrnoCode(error, "ENOENT")) {
          throw error;
        }
        return [];
      });
    pending.push(
      ...administrations.map((name) =>
        path.join(metadata.commonDir, "worktrees", name, "config.worktree"),
      ),
    );
    const visited = new Set<string>();
    while (pending.length) {
      assertCurrent();
      const file = pending.pop()!;
      if (file === nullConfig) {
        continue;
      }
      if (visited.has(file)) {
        continue;
      }
      if (visited.size >= 256 || file.includes("\n")) {
        throw new Error("Git config inventory is incomplete");
      }
      visited.add(file);
      const read = readGitConfigurationFile(file, assertCurrent);
      for (const dependency of read.paths) {
        paths.add(dependency);
      }
      if (read.contents === undefined) {
        continue;
      }
      for (const target of await included(read.contents)) {
        if (!target) {
          throw new Error("Git config include path is unavailable");
        }
        pending.push(
          path.isAbsolute(target) ? target : `${path.dirname(file)}${path.sep}${target}`,
        );
      }
    }
    return { paths: [...paths], complete: true };
  } catch {
    assertCurrent();
    return { paths: [...paths], complete: false };
  }
}

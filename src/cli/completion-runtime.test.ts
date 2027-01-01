import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it as baseIt, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withEnvAsync } from "../test-utils/env.js";
import { restoreMocksAndEnvs } from "../test-utils/mock-cleanup.js";
import {
  type CompletionShell,
  formatCompletionReloadCommand,
  installCompletion,
  isCompletionInstalled,
  removeCompletionRegistrations,
  resolveCompletionCachePath,
  resolveCompletionProfileHint,
  resolveCompletionProfilePath,
  resolveShellFromEnv,
  usesSlowDynamicCompletion,
} from "./completion-runtime.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(restoreMocksAndEnvs);
const windowsShells = {
  core: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
  legacy: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
};

const completionTest = (portable = false, statePrefix = "openclaw-completion-state-") =>
  baseIt.extend<{ homeDir: string; stateDir: string }>({
    homeDir: async ({ task }, use) => use(tempDirs.make(`openclaw-home-${task.id}-`)),
    stateDir: [
      async ({ homeDir }, use) => {
        const stateDir = portable ? path.join(homeDir, ".openclaw") : tempDirs.make(statePrefix);
        await withEnvAsync(
          {
            HOME: homeDir,
            USERPROFILE: homeDir,
            OPENCLAW_STATE_DIR: stateDir,
            XDG_CONFIG_HOME: undefined,
            ZDOTDIR: undefined,
          },
          () => use(stateDir),
        );
      },
      { auto: true },
    ],
  });
const it = completionTest();
const portableIt = completionTest(true);
const literalIt = completionTest(false, "completion-$dollar Ada's !42-$state's-");

async function writeText(filePath: string, content: string | Buffer) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
  return filePath;
}
const writeCompletionCache = (shell: CompletionShell, content = "# completion\n") =>
  writeText(resolveCompletionCachePath(shell, "openclaw"), content);
const writeProfile = (shell: CompletionShell, content: string | Buffer) =>
  writeText(resolveCompletionProfilePath(shell), content);

const readProfile = (profilePath: string) => fs.readFile(profilePath, "utf8");
const removeSelectedCompletion = (stateDir: string, assertCurrent = () => {}) =>
  removeCompletionRegistrations({ stateDirs: [stateDir], preservePaths: [], assertCurrent });

it.skipIf(process.platform === "win32")(
  "escapes terminal controls in installation messages without changing profile paths",
  async ({ homeDir }) => {
    const profileDir = path.join(
      homeDir,
      "profiles-café\u001b[31m\noperator-forged\tend\rrow\u0007",
    );
    vi.stubEnv("ZDOTDIR", profileDir);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cachePath = await writeCompletionCache("zsh");

    await installCompletion("zsh", false);
    const profilePath = path.join(profileDir, ".zshrc");
    const installed = await readProfile(profilePath);
    expect(installed).toContain(cachePath);
    await installCompletion("zsh", false);
    expect(await readProfile(profilePath)).toBe(installed);

    const messages = [...warn.mock.calls, ...log.mock.calls].map((args) => args.join(" "));
    expect(messages.some((message) => message.includes("Profile not found"))).toBe(true);
    expect(messages.some((message) => message.includes("Installing completion"))).toBe(true);
    expect(messages).toContain("Completion installed. Restart your shell to load it.");
    expect(messages.some((message) => message.includes("already installed"))).toBe(true);
    for (const message of messages) {
      expect(message).not.toMatch(/\p{Cc}/u);
    }
    expect(messages.join("\n")).toContain("profiles-café\\noperator-forged\\tend\\rrow");
  },
);

it.skipIf(process.platform === "win32").for([false, true])(
  "rejects non-regular profiles without replacing them (FIFO=%s)",
  async (fifo, { homeDir }) => {
    await writeCompletionCache("zsh");
    const profilePath = path.join(homeDir, ".zshrc");
    await (fifo ? execFileSync("mkfifo", [profilePath]) : fs.symlink("/dev/null", profilePath));
    await expect(isCompletionInstalled("zsh")).rejects.toThrow(/regular file/);
    await expect(usesSlowDynamicCompletion("zsh")).rejects.toThrow(/regular file/);
    await expect(installCompletion("zsh", true)).rejects.toThrow(/regular file/);
    if (fifo) {
      expect((await fs.lstat(profilePath)).isFIFO()).toBe(true);
    }
  },
);

function expectProfileMode(profilePath: string) {
  return process.platform === "win32"
    ? Promise.resolve()
    : fs.stat(profilePath).then((stat) => expect(stat.mode & 0o777).toBe(0o640));
}

it.skipIf(process.platform === "win32").for([
  ["zsh", "ZDOTDIR", ".zshrc"],
  ["fish", "XDG_CONFIG_HOME", "fish/config.fish"],
  ["powershell", "XDG_CONFIG_HOME", "powershell/Microsoft.PowerShell_profile.ps1"],
  ["zsh", "HOME", ".zshrc"],
  ["bash", "HOME", ".bash_profile"],
  ["fish", "HOME", ".config/fish/config.fish"],
] as const)(
  "preserves %s profile traversal through symlinked %s before parent components",
  async ([shell, variable, profileName], { homeDir }) => {
    const profileParent = tempDirs.make(`openclaw-${shell}-symlink-profiles-`);
    const nestedProfiles = path.join(profileParent, "nested");
    const linkedProfiles = path.join(homeDir, "linked-profiles");
    await fs.mkdir(nestedProfiles, { recursive: true });
    await fs.symlink(nestedProfiles, linkedProfiles, "dir");
    const startupDir = `${linkedProfiles}${path.sep}..`;
    vi.stubEnv(variable, startupDir);
    const cachePath = await writeCompletionCache(shell, "OPENCLAW_COMPLETION_LOADED=ready\n");
    await installCompletion(shell, true, "openclaw");
    await expect(readProfile(path.join(profileParent, profileName))).resolves.toContain(cachePath);
    const hintRoot =
      shell === "powershell" ? startupDir : variable !== "HOME" ? "~/linked-profiles/.." : "~";
    expect(resolveCompletionProfileHint(shell)).toBe(`${hintRoot}/${profileName}`);
  },
);

it.each([
  ["", "/.zshrc"],
  ["~/literal startup", "./~/literal startup/.zshrc"],
  ["../startup", "../startup/.zshrc"],
])("preserves literal and set-but-empty Zsh startup directories: %s", (root, expected) => {
  vi.stubEnv("ZDOTDIR", root);
  const resolve = root === "" ? resolveCompletionProfilePath : resolveCompletionProfileHint;
  expect(resolve("zsh")).toBe(expected.replaceAll("/", path.sep));
});

literalIt.for(["bash", "zsh"] as const)(
  "loads literal %s profiles with spaces and quotes",
  async (shell) => {
    const bash = shell === "bash";
    const profilePath = bash
      ? resolveCompletionProfilePath(shell)
      : path.join(tempDirs.make("openclaw zsh Ada's !42 reload profile-"), ".shellrc");
    await fs.writeFile(
      profilePath,
      bash ? "export COMPLETION_PROOF=value\\ \n" : "OPENCLAW_COMPLETION_LOADED=ready\n",
    );
    if (bash) {
      await writeCompletionCache(shell, "complete -W 'status' openclaw\n");
      await installCompletion(shell, true, "openclaw");
      await expect(isCompletionInstalled(shell, "openclaw")).resolves.toBe(true);
      await expect(usesSlowDynamicCompletion(shell, "openclaw")).resolves.toBe(false);
    }
    const reloadCommand = formatCompletionReloadCommand(shell, profilePath);
    if (!bash) {
      expect(reloadCommand).toBe(`source '${profilePath.replaceAll("'", "'\\''")}'`);
    }
    const probe = bash
      ? 'complete -p openclaw; printf "<%s>\\n" "$COMPLETION_PROOF"'
      : '[ "$OPENCLAW_COMPLETION_LOADED" = ready ]';
    const result = spawnSync(
      shell,
      [...(bash ? ["--noprofile", "--norc"] : []), "-c", `${reloadCommand}; ${probe}`],
      { encoding: "utf8" },
    );
    if (bash) {
      expect(result).toMatchObject({ stderr: "", status: 0 });
      expect(result.stdout).toBe("complete -W 'status' openclaw\n<value >\n");
    } else if (result.error) {
      expect(result.error).toHaveProperty("code", expect.stringMatching(/^(ENOENT|EACCES)$/));
    } else {
      expect(result).toMatchObject({ stderr: "", status: 0 });
    }
  },
);

it.for([
  ["install", "Failed to install completion: injected completion profile write failure"],
  ["remove", "injected completion profile write failure"],
  ["invalidate", "completion ownership invalidated"],
  ["concurrent", "Completion profile changed during cleanup"],
] as const)(
  "preserves an existing profile when atomic publication fails: %s",
  async ([operation, error], { homeDir, stateDir }) => {
    const cachePath = await writeCompletionCache("zsh");
    const original =
      "export IMPORTANT=keep\n" + (operation === "install" ? "" : `source "${cachePath}"\n`);
    const profilePath = await writeProfile("zsh", original);
    const edit = operation === "concurrent" ? "export CONCURRENT=keep\n" : "";
    await fs.chmod(profilePath, 0o640);
    const open = fs.open;
    let current = true;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementation(async () => {
        await sync();
        if (operation === "invalidate") {
          current = false;
        } else if (edit) {
          await fs.appendFile(profilePath, edit);
        } else {
          await handle.truncate(1);
          throw new Error("injected completion profile write failure");
        }
      });
      return handle;
    });
    const assertCurrent = () => {
      if (!current) {
        throw new Error("completion ownership invalidated");
      }
    };
    await expect(
      operation === "install"
        ? installCompletion("zsh", true, "openclaw")
        : removeSelectedCompletion(stateDir, assertCurrent),
    ).rejects.toThrow(error);
    await expect(readProfile(profilePath)).resolves.toBe(original + edit);
    await expectProfileMode(profilePath);
    expect(await fs.readdir(homeDir)).toEqual([".zshrc"]);
  },
);

it.skipIf(process.platform === "win32").for([false, true])(
  "preserves a profile symlink while writing its target (dangling=%s)",
  async (dangling, { homeDir, stateDir }) => {
    const cachePath = await writeCompletionCache("zsh");
    const targetDir = dangling
      ? path.join(homeDir, "managed")
      : tempDirs.make("completion-target-");
    const targetPath = path.join(targetDir, "zshrc");
    const profilePath = path.join(homeDir, ".zshrc");
    await fs.mkdir(targetDir, { recursive: true });
    if (!dangling) {
      await fs.writeFile(targetPath, "export IMPORTANT=keep\n", "utf8");
    }
    await fs.symlink(dangling ? path.join("managed", "zshrc") : targetPath, profilePath);
    await installCompletion("zsh", true, "openclaw");
    expect((await fs.lstat(profilePath)).isSymbolicLink()).toBe(true);
    const profile = await readProfile(targetPath);
    if (dangling) {
      expect(await fs.readlink(profilePath)).toBe(path.join("managed", "zshrc"));
      expect(profile).toContain("# OpenClaw Completion");
    } else {
      expect(profile).toContain("export IMPORTANT=keep\n");
      expect(profile).toContain(cachePath);
    }
    const alias = path.join(homeDir, ".bashrc");
    await fs.symlink(targetPath, alias);
    await expect(removeSelectedCompletion(stateDir)).resolves.toEqual([profilePath]);
    await expect(readProfile(targetPath)).resolves.toBe(
      dangling ? "" : "export IMPORTANT=keep\n\n",
    );
    expect((await fs.lstat(profilePath)).isSymbolicLink()).toBe(true);
    expect(await fs.readlink(alias)).toBe(targetPath);
  },
);

literalIt(
  "replaces the current fish source after the literal state directory changes",
  async ({ stateDir }) => {
    const shell = "fish";
    const previousStateDir = tempDirs.make(
      `openclaw-completion-previous-${process.platform === "win32" ? "" : '"'}$state's ‘quoted’-`,
    );
    const profilePath = resolveCompletionProfilePath(shell);
    await withEnvAsync({ OPENCLAW_STATE_DIR: previousStateDir }, async () => {
      await writeCompletionCache(shell, "# previous completion\n");
      await installCompletion(shell, true, "openclaw");
    });
    const previousSource = (await readProfile(profilePath)).trim().split("\n").at(-1)!;

    await writeCompletionCache(shell, "# current completion\n");
    await installCompletion(shell, true, "openclaw");

    const profile = await readProfile(profilePath);
    expect(profile).not.toContain(previousSource);
    expect(profile.match(/^# OpenClaw Completion$/gm)).toHaveLength(1);
    await expect(isCompletionInstalled(shell, "openclaw")).resolves.toBe(true);
    await installCompletion(shell, true, "openclaw");
    await expect(readProfile(profilePath)).resolves.toBe(profile);
    await expect(removeSelectedCompletion(stateDir)).resolves.toEqual([profilePath]);
    await expect(readProfile(profilePath)).resolves.toBe("");
  },
);

it("preserves unrelated sources during installation and selected-state removal", async ({
  homeDir,
  stateDir: root,
}) => {
  const stateDir = path.join(root, process.platform === "win32" ? "state" : "literal\nstate");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  const cachePath = await writeCompletionCache("bash", "# current completion\n");
  const unrelatedSource = 'source "/opt/tools/completions/openclaw.zsh"';
  const unmarkedPriorSource = 'source "/opt/tools/completions/openclaw.bash"';
  const markedUserSources = [
    "source '/opt/tools/not-completions/openclaw.bash'",
    "source '/opt/tools/completions/openclaw.zsh'",
    "[ -f '/other/completions/openclaw.bash' ] && source '/opt/tools/completions/openclaw.bash'",
    '[ -f "/opt/tools/completions/openclaw.bash" ] && source "/opt/tools/completions/openclaw.bash"; export IMPORTANT=keep',
    "source '/opt/tools/completions/openclaw.bash'; export IMPORTANT=keep",
    'source "/old/completions/openclaw.bash"; printf "%s" "/other/completions/openclaw.bash"',
    "source '/opt/tools/completions/openclaw.bash",
    '. "/opt/tools/completions/openclaw.bash"',
  ];
  const profilePath = await writeProfile(
    "bash",
    [
      unrelatedSource,
      unmarkedPriorSource,
      ...markedUserSources.flatMap((source) => ["# OpenClaw Completion", source]),
      "",
    ].join("\n"),
  );

  await installCompletion("bash", true, "openclaw");

  const profile = await readProfile(profilePath);
  for (const source of [unrelatedSource, unmarkedPriorSource, ...markedUserSources]) {
    expect(profile).toContain(`${source}\n`);
  }
  expect(profile).toContain(cachePath);

  const keptState = path.join(stateDir, "kept");
  const keptCache = resolveCompletionCachePath("bash", "openclaw", keptState);
  const retained =
    [unrelatedSource, unmarkedPriorSource, ...markedUserSources].join("\n") +
    `\n# OpenClaw Completion\r\nexport IMPORTANT=keep\n# OpenClaw Completion\nsource "${keptCache}"\r\nsource "${cachePath}"; export COMPOUND=keep\r\nsource <(openclaw completion --shell bash)\n`;
  const content = Buffer.from(
    `# OpenClaw Completion\r\n[ -f "${cachePath}" ] && source "${cachePath}"\n${retained}source "${cachePath}"`,
  );
  const expected = Buffer.from(retained);
  expected[0] = 0xff;
  content[content.indexOf(retained)] = 0xff;
  const profiles = [path.join(homeDir, ".bashrc"), profilePath];
  for (const file of profiles) {
    await fs.writeFile(file, content);
    await fs.chmod(file, 0o640);
  }
  const opts = { stateDirs: [stateDir, keptState], preservePaths: [keptState] };
  const tree = (await fs.readdir(homeDir)).toSorted();
  for (const removal of [{ dryRun: true }, { assertCurrent: () => {} }] as const) {
    await expect(removeCompletionRegistrations({ ...opts, ...removal })).resolves.toEqual(profiles);
    for (const file of profiles) {
      await expect(fs.readFile(file)).resolves.toEqual("dryRun" in removal ? content : expected);
      await expectProfileMode(file);
    }
    expect((await fs.readdir(homeDir)).toSorted()).toEqual(tree);
  }
});

it.for([
  ["bash", undefined, 'source <(openclaw completion --shell bash >"$HOME/completion.log")'],
  [
    "bash",
    'eval "$(openclaw completion --shell bash)"',
    "alias refresh_openclaw='openclaw completion --write-state'",
  ],
  [
    "powershell",
    "openclaw completion --shell powershell | Out-String | Invoke-Expression",
    "$refresh = 'openclaw completion --write-state' # café",
  ],
] as const)(
  "migrates %s completion without deleting user commands: %s",
  async ([shell, replaced, retained], { stateDir }) => {
    const bom = shell === "powershell" ? "\uFEFF" : "";
    const encoding = bom ? "utf16le" : "utf8";
    await writeCompletionCache(shell);
    const lines = [replaced, retained, ""].filter((line) => line !== undefined).join("\n");
    const profilePath = await writeProfile(shell, Buffer.from(bom + lines, encoding));
    await expect(usesSlowDynamicCompletion(shell, "openclaw")).resolves.toBe(Boolean(replaced));
    await installCompletion(shell, true, "openclaw");
    const profile = (await fs.readFile(profilePath)).toString(encoding);
    expect(profile).toContain(retained + "\n");
    await expect(isCompletionInstalled(shell, "openclaw")).resolves.toBe(true);
    if (replaced) {
      expect(profile).not.toContain(replaced);
      await expect(removeSelectedCompletion(stateDir)).resolves.toEqual([profilePath]);
      const removed = Buffer.from(`${bom}${retained}\n\n`, encoding);
      await expect(fs.readFile(profilePath)).resolves.toEqual(removed);
    }
  },
);

it.each([
  ["powershell", "C:\\Users\\Ada\\profile.ps1", ". 'C:\\Users\\Ada\\profile.ps1'"],
  ["bash", "~/Ada's !42 profile/.shellrc", "source ~/'Ada'\\''s !42 profile/.shellrc'"],
] as const)("quotes literal %s reload paths with native expansion", (shell, profile, expected) => {
  expect(formatCompletionReloadCommand(shell, profile)).toBe(expected);
});

it.each([
  ["C:\\Windows\\System32\\cmd.exe", "win32", "powershell", "PowerShell"],
  [windowsShells.core, "win32", "powershell", "PowerShell"],
  [windowsShells.legacy, "win32", "powershell", "WindowsPowerShell"],
  [undefined, "linux", "zsh", undefined],
] as const)("detects %s on %s and resolves its profile", (shell, platform, expected, directory) => {
  const home = "C:\\Users\\Ada";
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  vi.spyOn(os, "homedir").mockReturnValue(home);
  vi.stubEnv("HOME", undefined);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("SHELL", shell);
  expect(resolveShellFromEnv()).toBe(expected);
  if (directory) {
    expect(resolveCompletionProfilePath("powershell")).toBe(
      path.win32.join(home, "Documents", directory, "Microsoft.PowerShell_profile.ps1"),
    );
  }
});

it.for([
  ["work", undefined, "openclaw", "openclaw --profile work"],
  ["dev", undefined, "openclaw", "openclaw --profile dev"],
  [undefined, "demo", "openclaw", "openclaw --container demo"],
  [undefined, undefined, "openclaw", "openclaw"],
  ["work", undefined, "myclaw", "myclaw"],
] as const)(
  "suggests the missing-cache command for %s, %s, %s",
  async ([profile, container, binName, command]) => {
    vi.stubEnv("OPENCLAW_PROFILE", profile);
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", container);
    await expect(installCompletion("bash", false, binName)).rejects.toThrow(
      `Run \`${command} completion --write-state\` first.`,
    );
  },
);

it("rejects missing-cache installation and leaves an empty home untouched by removal dry-run", async ({
  homeDir,
  stateDir,
}) => {
  await expect(installCompletion("zsh", true, "openclaw")).rejects.toThrow(
    "Completion cache not found",
  );
  await expect(
    removeCompletionRegistrations({ stateDirs: [stateDir], preservePaths: [], dryRun: true }),
  ).resolves.toEqual([]);
  expect(await fs.readdir(homeDir)).toEqual([]);
  const cachePath = resolveCompletionCachePath("bash", "openclaw");
  await writeProfile(
    "bash",
    `# OpenClaw Completion\n[ -f "${cachePath}" ] && source "${cachePath}"\n`,
  );
  await expect(isCompletionInstalled("bash", "openclaw")).resolves.toBe(true);
});

portableIt.skipIf(process.platform === "win32").for([
  [
    "bash",
    '[ -f "$HOME/.openclaw/completions/openclaw.bash" ] && . "$HOME/.openclaw/completions/openclaw.bash"',
    true,
  ],
  [
    "bash",
    '[[ -f "${HOME}/.openclaw/completions/openclaw.bash" ]] && . "${HOME}/.openclaw/completions/openclaw.bash"',
    true,
  ],
  [
    "bash",
    '# User text 合法 � 😀\n# OpenClaw Completion\n[[ -f "${HOME}/.openclaw/completions/openclaw.bash" ]] && source "${HOME}/.openclaw/completions/openclaw.bash"',
    true,
  ],
  [
    "fish",
    'test -f "$HOME/.openclaw/completions/openclaw.fish"; and source "$HOME/.openclaw/completions/openclaw.fish"',
    true,
  ],
  [
    "bash",
    '# OpenClaw Completion\n[ -f "$HOME/.other/completions/openclaw.bash" ] && source "$HOME/.other/completions/openclaw.bash"',
    false,
  ],
] as const)(
  "preserves %s hook %s (recognized=%s)",
  async ([shell, hook, recognized], { homeDir, stateDir }) => {
    const profilePath = path.join(
      homeDir,
      shell === "bash" ? ".bashrc" : ".config/fish/config.fish",
    );
    const cachePath = await writeCompletionCache(
      shell,
      shell === "bash"
        ? "complete -W 'completion doctor' openclaw\n"
        : "# cached fish completion\n",
    );
    if (shell === "bash" && recognized) {
      expect(cachePath).toBe(path.join(stateDir, "completions", "openclaw.bash"));
    }
    await writeText(profilePath, hook + "\n");
    await expect(isCompletionInstalled(shell, "openclaw")).resolves.toBe(recognized);
    await installCompletion(shell, true, "openclaw");
    const first = await readProfile(profilePath);
    if (recognized) {
      expect(first).toBe(hook + "\n");
    } else {
      expect(first).toContain(hook.split("\n")[1] + "\n");
      expect(first).toContain("# OpenClaw Completion");
      expect(first).toContain(cachePath);
      await expect(isCompletionInstalled(shell, "openclaw")).resolves.toBe(true);
    }
    await installCompletion(shell, true, "openclaw");
    await expect(readProfile(profilePath)).resolves.toBe(first);
    if (shell === "bash" && recognized) {
      const freshBash = spawnSync(
        "bash",
        ["-c", `source "${profilePath}" && complete -p openclaw`],
        { encoding: "utf8" },
      );
      expect(freshBash).toMatchObject({ stderr: "", status: 0 });
      expect(freshBash.stdout).toContain("openclaw");
    }
    await expect(removeSelectedCompletion(stateDir)).resolves.toEqual(
      recognized ? [] : [profilePath],
    );
    await expect(readProfile(profilePath)).resolves.toBe(
      recognized ? hook + "\n" : hook.split("\n")[1] + "\n\n",
    );
  },
);

const extglobPrefix = 'shopt -s extglob\nis_ab() { case "$1" in @(a|b)) return 0 ;; esac; }\n';
const guardedBash = (body: string, after = "", before = "") =>
  `${before}if command -v openclaw >/dev/null 2>&1; then\n${body}\nfi\nexport AFTER_GUARD=kept\n${after}`;
const cachedBashHook = (cachePath: string): string =>
  `# OpenClaw Completion\n[ -f '${cachePath}' ] && source '${cachePath}'`;
const loadBashProfile = (profilePath: string) =>
  spawnSync(
    "bash",
    [
      "-c",
      `openclaw() { :; }; source "${profilePath}" && echo "$AFTER_GUARD"; complete -p openclaw 2>/dev/null`,
    ],
    { encoding: "utf8" },
  );

it.skipIf(process.platform === "win32").for([
  ["an indented hook", "  source <(openclaw completion --shell bash)", "  true", false, ""],
  ["a flush-left hook", "source <(openclaw completion --shell bash)", "true", false, ""],
  [
    "a marked hook",
    "  # OpenClaw Completion\n  source <(openclaw completion --shell bash)",
    "  true",
    false,
    "",
  ],
  [
    "a hook beside a top-level hook",
    '  eval "$(openclaw completion)"\n  alias oc=openclaw',
    "  alias oc=openclaw",
    true,
    "",
  ],
  [
    "a hook in a profile that enables extglob",
    "  source <(openclaw completion --shell bash)",
    "  true",
    false,
    extglobPrefix,
  ],
] as const)(
  "keeps a guarded Bash block valid when upgrading %s",
  async ([, body, upgradedBody, topLevel, before], { homeDir }) => {
    const profilePath = path.join(homeDir, ".bashrc");
    const cachePath = await writeCompletionCache("bash", "complete -W 'doctor' openclaw\n");
    const topLevelHook = `\n${cachedBashHook(cachePath)}\n`;
    await writeText(profilePath, guardedBash(body, topLevel ? topLevelHook : "", before));

    await installCompletion("bash", true, "openclaw");

    const upgraded = guardedBash(upgradedBody, topLevelHook, before);
    await expect(readProfile(profilePath)).resolves.toBe(upgraded);
    await expect(usesSlowDynamicCompletion("bash", "openclaw")).resolves.toBe(false);
    expect(loadBashProfile(profilePath)).toMatchObject({
      stderr: "",
      stdout: "kept\ncomplete -W 'doctor' openclaw\n",
    });
    await installCompletion("bash", true, "openclaw");
    await expect(readProfile(profilePath)).resolves.toBe(upgraded);
  },
);

it.skipIf(process.platform === "win32").for([
  [
    "with extended patterns",
    (body: string, after: string) => guardedBash(body, after, extglobPrefix),
  ],
  [
    "in a negated subshell",
    (body: string, after: string) => `!(\n${body}\n)\nexport AFTER_GUARD=kept\n${after}`,
  ],
] as const)(
  "retires a guarded Bash hook %s in a profile shared with Zsh during state removal",
  async ([, profile], { homeDir, stateDir }) => {
    const profilePath = path.join(homeDir, ".bashrc");
    const cachePath = await writeCompletionCache("bash", "complete -W 'doctor' openclaw\n");
    await writeText(
      profilePath,
      profile(`source "${cachePath}"`, `\n${cachedBashHook(cachePath)}\n`),
    );
    await fs.symlink(profilePath, path.join(homeDir, ".zshrc"));

    await expect(removeSelectedCompletion(stateDir)).resolves.toEqual([
      path.join(homeDir, ".zshrc"),
    ]);
    await fs.rm(cachePath);

    await expect(readProfile(profilePath)).resolves.toBe(profile("true", "\n"));
    expect(loadBashProfile(profilePath)).toMatchObject({ stderr: "", stdout: "kept\n" });
  },
);

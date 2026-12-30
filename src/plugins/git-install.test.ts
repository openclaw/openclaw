import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { DiagnosticEventPayload } from "../infra/diagnostic-events.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import type { validatePackagePluginInstallSource } from "./install-installed-package.js";
import {
  requestDeferredPluginInstall,
  takePluginInstallTransaction,
} from "./install-transaction.js";

const runCommandWithTimeoutMock = vi.fn();
const validatePackagePluginInstallSourceMock = vi.fn();
const scanAndLinkInstalledPackageMock = vi.fn();
const preflightPluginGitInstallPolicyMock = vi.fn();
const demoSpec = "git:github.com/acme/demo";
const clonePrefix = ["git", "clone", "--no-hardlinks"];

vi.mock("../process/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../process/exec.js")>()),
  runCommandBuffered: async (...args: unknown[]) => {
    const result = await runCommandWithTimeoutMock(...args);
    return { ...result, stdout: Buffer.from(result.stdout), stderr: Buffer.from(result.stderr) };
  },
  runCommandWithTimeout: (...args: unknown[]) => runCommandWithTimeoutMock(...args),
}));

vi.mock("./install-installed-package.js", async () => {
  const actual = await vi.importActual<typeof import("./install-installed-package.js")>(
    "./install-installed-package.js",
  );
  return {
    ...actual,
    validatePackagePluginInstallSource: (...args: unknown[]) =>
      validatePackagePluginInstallSourceMock(...args),
    scanAndLinkInstalledPackage: (...args: unknown[]) => scanAndLinkInstalledPackageMock(...args),
  };
});

vi.mock("./install-security-scan.js", async () => {
  const actual = await vi.importActual<typeof import("./install-security-scan.js")>(
    "./install-security-scan.js",
  );
  return {
    ...actual,
    preflightPluginGitInstallPolicy: (...args: unknown[]) =>
      preflightPluginGitInstallPolicyMock(...args),
  };
});

vi.resetModules();

const { installPluginFromGitSpec } = await import("./git-install.js");
const {
  formatLocalGitSpecForDisplay,
  parseGitPluginSpec,
  resolveLocalGitSourcePath,
  resolveWindowsGitFilePath,
} = await import("./git-source-spec.js");
const { onInternalDiagnosticEvent } = await import("../infra/diagnostic-events.js");
const install = (options: Partial<Parameters<typeof installPluginFromGitSpec>[0]> = {}) =>
  installPluginFromGitSpec({ spec: demoSpec, ...options });
const read = (dir: string, name: string) => fs.readFile(path.join(dir, name), "utf8");
const normalizedDemoSpec = "git:https://github.com/acme/demo.git";

function expectedGitRepoDir(gitDir: string, normalizedSpec: string): string {
  const hash = createHash("sha256")
    .update(redactSensitiveUrlLikeString(normalizedSpec))
    .digest("hex")
    .slice(0, 16);
  return path.join(gitDir, `git-${hash}`, "repo");
}

function expectParsedGitSpec(spec: string) {
  return expectDefined(parseGitPluginSpec(spec), `git plugin spec: ${spec}`);
}
function commandArgvAt(index: number): string[] {
  const call = expectDefined(runCommandWithTimeoutMock.mock.calls[index], `command #${index + 1}`);
  return call[0] as string[];
}
const cloneDestination = () =>
  path.resolve(expectDefined(commandArgvAt(0).at(-1), "clone destination"));

function firstInstallOptions() {
  return validatePackagePluginInstallSourceMock.mock.calls[0]?.[0] as
    | Parameters<typeof validatePackagePluginInstallSource>[0]
    | undefined;
}

function npmCommandCount() {
  return runCommandWithTimeoutMock.mock.calls.filter(([argv]) =>
    (argv as string[]).includes("--ignore-scripts"),
  ).length;
}

type GitResult = Awaited<ReturnType<typeof installPluginFromGitSpec>>;
function expectSuccess(result: GitResult): asserts result is Extract<GitResult, { ok: true }> {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(result.error);
  }
}
function expectFailure(
  result: GitResult,
  message: string,
): asserts result is Extract<GitResult, { ok: false }> {
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error("Expected failed git install");
  }
  expect(result.error).toContain(message);
}

function mockGitCommands(...outputs: Array<string | { code: number; stderr: string }>) {
  for (const output of outputs) {
    runCommandWithTimeoutMock.mockResolvedValueOnce(
      typeof output === "string"
        ? { code: 0, stdout: output, stderr: "" }
        : { stdout: "", ...output },
    );
  }
}

function mockSuccessfulPackageInstall(
  files: Record<string, string> = {},
  version: string | null = "1.2.3",
) {
  validatePackagePluginInstallSourceMock.mockImplementation(
    async ({ packageDir }: { packageDir: string }) => {
      await fs.mkdir(packageDir, { recursive: true });
      for (const [name, content] of Object.entries(files)) {
        await fs.writeFile(path.join(packageDir, name), content);
      }
      return validatedPackage(version);
    },
  );
}

function validatedPackage(version: string | null = "1.2.3") {
  return {
    ok: true,
    plugin: {
      pluginId: "demo",
      ...(version ? { version } : {}),
      extensions: ["index.js"],
      hasRuntimeDependencies: false,
      peerDependencies: {},
    },
  };
}

function mockPreparedInstall(files: Record<string, string> = {}, version: string | null = "1.2.3") {
  mockGitCommands("", "abc123\n", "");
  mockSuccessfulPackageInstall(files, version);
}

async function installWithSecurityEvents(options: Parameters<typeof installPluginFromGitSpec>[0]) {
  const events: Extract<DiagnosticEventPayload, { type: "security.event" }>[] = [];
  const stop = onInternalDiagnosticEvent((event, metadata) => {
    if (metadata.trusted && event.type === "security.event") {
      events.push(event);
    }
  });
  try {
    return { result: await installPluginFromGitSpec(options), events };
  } finally {
    stop();
  }
}

describe("parseGitPluginSpec", () => {
  it("displays a local path and ref without changing the clone URL", () => {
    const repo = path.resolve("checkouts/@acme/demo");
    const url = pathToFileURL(repo).href.replaceAll("@", "%40");
    const spec = `git:${url}@feature/foo`;
    expect(formatLocalGitSpecForDisplay(spec)).toBe(`${repo} (ref: feature/foo)`);
    expect(expectParsedGitSpec(spec).url).toBe(url);
  });

  it.each([undefined, "feature/foo"])("keeps the scoped checkout when the ref is %s", (ref) => {
    const repo = "./checkouts/@acme/demo";
    const spec = ref ? `${repo}@${ref}` : repo;
    expect(expectParsedGitSpec(`git:${spec}`)).toMatchObject({ url: path.resolve(repo), ref });
  });

  it.each(["./my-plugin", "../my-plugin"])("resolves %s from the caller's directory", (repo) => {
    expect(expectParsedGitSpec(`git:${repo}@v1`)).toMatchObject({
      url: path.resolve(repo),
      ref: "v1",
    });
  });

  it.skipIf(process.platform !== "win32").each([
    [".\\plugin fixtures\\local ü 空", "main"],
    ["..\\plugin fixtures\\local ü 空", "main"],
    ["C:\\plugin fixtures\\local ü 空", "main"],
    ["C:/repos/@acme/plugin.git", "feature/release.git"],
    [".\\plugin fixtures\\local", "release.git"],
  ])("resolves a native Windows local repository and its ref: %s", (repository, ref) => {
    const expectedPath = path.resolve(repository);
    const parsed = expectParsedGitSpec(`git:${repository}@${ref}`);
    expect(parsed).toMatchObject({ url: expectedPath, ref });
    expect(expectParsedGitSpec(parsed.normalizedSpec)).toMatchObject({
      url: expectedPath,
      ref,
    });
  });

  it
    .skipIf(process.platform !== "win32")
    .each([
      "C:\\repos\\@acme\\plugin.git",
      "C:/repos/@acme/plugin.git",
      "C:\\repos/@acme/plugin.git",
      "C:/repos/team@acme/plugin.git",
      "C:/repos/@acme/plugin",
      "C:\\repos\\plugin@release.git",
    ])("preserves literal @ characters in an absolute repository path: %s", (repository) => {
    expect(expectParsedGitSpec(`git:${repository}`)).toMatchObject({
      url: path.resolve(repository),
      ref: undefined,
    });
  });

  it.skipIf(process.platform !== "win32")(
    "supports an unambiguous .git-ending ref on an absolute repository",
    () => {
      const parsed = expectParsedGitSpec("git:C:\\repos\\plugin#release.git");
      expect(parsed).toMatchObject({ url: path.resolve("C:\\repos\\plugin"), ref: "release.git" });
      expect(expectParsedGitSpec(parsed.normalizedSpec)).toMatchObject({
        url: parsed.url,
        ref: "release.git",
      });
    },
  );

  it.skipIf(process.platform !== "win32")(
    "preserves a local @ ancestor through file-URL transport",
    () => {
      const native = expectParsedGitSpec("git:C:/repos/@acme/plugin");
      const url = pathToFileURL(native.url).href;
      expect(expectParsedGitSpec(`git:${url}`)).toMatchObject({ url, ref: undefined });
    },
  );

  it.each([
    ["git:github.com/acme/demo@v1.2.3", "v1.2.3"],
    ["git:acme/demo@feature/foo", "feature/foo"],
    ["git:acme/demo#main", "main"],
  ])("normalizes GitHub shorthand and ref selectors: %s", (spec, ref) => {
    expect(expectParsedGitSpec(spec)).toMatchObject({
      url: "https://github.com/acme/demo.git",
      ref,
      label: "acme/demo",
      normalizedSpec: `git:https://github.com/acme/demo.git@${ref}`,
    });
  });

  it.runIf(process.platform === "win32").each([
    ["file:////server/share/skill%20files/demo.git", "//server/share"],
    ["file:////localhost/share/skill%20files/demo.git", "//localhost/share"],
    ["file://localhost/share/skill%20files/demo.git", "//localhost/share"],
    ["file://LOCALHOST/C$/skill%20files/demo.git", "//LOCALHOST/C$"],
  ])("keeps UNC Git URL %s and resolves its share", (url, share) => {
    const parsed = expectParsedGitSpec(`git:${url}`);
    expect(parsed).toMatchObject({ url, normalizedSpec: `git:${url}` });
    expect(resolveLocalGitSourcePath(url)).toBe(path.join(share, "skill files", "demo.git"));
  });

  it.each(["#", "%23"])("keeps a Windows Git path component containing %s", (hash) => {
    expect(resolveWindowsGitFilePath(`file:///C:/repos/team${hash}blue/demo.git`)).toBe(
      String.raw`C:\repos\team#blue\demo.git`,
    );
  });

  it("treats an encoded backslash as a Git path separator only on Windows", () => {
    const url = pathToFileURL(path.resolve("checkouts")).href + "%5Cdemo";
    expect(resolveLocalGitSourcePath(expectParsedGitSpec(`git:${url}`).url)).toBe(
      path.resolve("checkouts\\demo"),
    );
  });

  it("keeps literal percent escapes in saved Git file URLs", () => {
    const url = `${pathToFileURL(path.resolve("a repo")).href}%ZZ`;
    expect(parseGitPluginSpec(`git:${url}`)).toMatchObject({ url, normalizedSpec: `git:${url}` });
    expect(resolveLocalGitSourcePath(url)).toBe(path.resolve("a repo%ZZ"));
    expect(resolveLocalGitSourcePath(`${url}%00`)).toBe(path.resolve("a repo%ZZ%00"));
  });

  it.skipIf(process.platform === "win32")("keeps non-UTF-8 Git file URL bytes on POSIX", () => {
    const url = "file:///checkouts/demo%FF";
    expect(resolveLocalGitSourcePath(url)).toEqual(Buffer.from("/checkouts/demo\xff", "latin1"));
    expect(expectParsedGitSpec(`git:${url}`).normalizedSpec).toBe(`git:${url}`);
  });

  it("treats a drive-relative Git source as local only on Windows", () => {
    const { url } = expectParsedGitSpec("git:C:demo.git");
    expect(resolveLocalGitSourcePath(url)).toBe(
      process.platform === "win32" ? path.resolve("C:demo.git") : undefined,
    );
  });

  it.each(["host:/team/demo.git", "git@host:team/demo.git"])(
    "does not resolve SSH source %s under the install directory",
    (url) => {
      expect(resolveLocalGitSourcePath(expectParsedGitSpec(`git:${url}`).url)).toBeUndefined();
    },
  );

  it("keeps scp-style clone URLs without treating git@ as a ref", () => {
    expect(expectParsedGitSpec("git:git@github.com:acme/demo.git@feature/foo")).toMatchObject({
      url: "git@github.com:acme/demo.git",
      ref: "feature/foo",
      label: "git@github.com:acme/demo",
    });
  });
});

describe("installPluginFromGitSpec", () => {
  let state: OpenClawTestState;
  const trackedTempDirs = useAutoCleanupTempDirTracker(afterEach);

  it.skipIf(process.platform === "win32").each([false, true])(
    "only treats an scp rewrite as local when Git confirms a repository (valid=%s)",
    async (valid) => {
      const { acquireGitSource } = await import("../infra/git-source.js");
      const root = await fs.realpath(trackedTempDirs.make("openclaw-colon-"));
      const name = "git@mirror:demo.git";
      await fs.mkdir(path.join(root, name));
      const missing = { code: 1, stderr: "not a repository" };
      mockGitCommands("", "origin", "", name, "", "", "origin", "", name);
      if (valid) {
        mockGitCommands("valid git directory");
      } else {
        mockGitCommands(missing, missing);
      }
      mockGitCommands("", "abc123\n");
      const cwd = process.cwd();
      try {
        process.chdir(root);
        const result = await acquireGitSource({
          url: "https://example.invalid/demo.git",
          label: "fixture",
          repoDir: path.join(root, "stage"),
          refMode: "resolve-remote",
          resolveOriginPath: resolveLocalGitSourcePath,
        });
        expect(result).toEqual({
          ok: true,
          commit: "abc123",
          ...(valid ? { origins: [{ originPath: name, originGitDir: `${name}/.git` }] } : {}),
        });
      } finally {
        process.chdir(cwd);
      }
    },
  );

  beforeEach(async () => {
    runCommandWithTimeoutMock.mockReset();
    validatePackagePluginInstallSourceMock.mockReset();
    scanAndLinkInstalledPackageMock.mockReset();
    scanAndLinkInstalledPackageMock.mockResolvedValue(null);
    preflightPluginGitInstallPolicyMock.mockReset();
    preflightPluginGitInstallPolicyMock.mockResolvedValue(null);
    state = await createOpenClawTestState({ label: "git-install" });
    vi.stubEnv("NPM_CONFIG_GLOBALCONFIG", await state.writeText("global-npmrc", ""));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await state.cleanup();
  });

  it("rejects option-leading clone sources before invoking git", async () => {
    const result = await install({ spec: "git:--upload-pack=/tmp/pwn.git", dryRun: true });

    expect(result).toEqual({
      ok: false,
      error: "unsupported git: plugin spec: git:--upload-pack=/tmp/pwn.git",
    });
    expect(runCommandWithTimeoutMock).not.toHaveBeenCalled();
  });

  it.each([
    ["install", undefined, undefined, 120_000, 300_000],
    ["update", undefined, undefined, undefined, undefined],
    ["update", 50, undefined, 50, 50],
    ["update", 500, null, undefined, undefined],
  ] as const)(
    "acquires and installs in %s mode with timeout %s and work timeout %s, preserving bounded ref probes",
    async (mode, timeoutMs, workTimeoutMs, gitWork, npmWork) => {
      mockGitCommands("", "abc123\n", "", "abc123\n", "");
      mockSuccessfulPackageInstall();

      const { result, events } = await installWithSecurityEvents({
        spec: "git:github.com/acme/demo@v1.2.3",
        expectedPluginId: "demo",
        mode,
        timeoutMs,
        workTimeoutMs,
      });

      expectSuccess(result);
      expect(result).toMatchObject({
        pluginId: "demo",
        git: { url: "https://github.com/acme/demo.git", ref: "v1.2.3", commit: "abc123" },
      });
      const cloneArgv = commandArgvAt(0);
      expect(cloneArgv.slice(0, 5)).toEqual([
        ...clonePrefix,
        "--",
        "https://github.com/acme/demo.git",
      ]);
      expect(cloneArgv[5]).toContain(`${path.sep}.openclaw-install-stage-`);
      expect(commandArgvAt(4)).toContain("--ignore-scripts");
      expect(runCommandWithTimeoutMock.mock.calls.map(([, options]) => options.timeoutMs)).toEqual([
        gitWork,
        timeoutMs ?? 120_000,
        gitWork,
        timeoutMs ?? 120_000,
        npmWork,
      ]);
      expect(firstInstallOptions()).toMatchObject({
        expectedPluginId: "demo",
        packageDir: cloneArgv[5],
        installPolicyRequest: {
          kind: "plugin-git",
          requestedSpecifier: "git:github.com/acme/demo@v1.2.3",
        },
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        action: "plugin.installed",
        outcome: "success",
        target: { kind: "plugin", name: "demo" },
        attributes: {
          source_family: "git",
          mode: "install",
          extension_count: 1,
          has_version: true,
        },
      });
    },
  );

  it("does not emit git install success when committing the managed repo fails", async () => {
    const gitRoot = trackedTempDirs.make("openclaw-git-install-fail-");
    const gitDir = path.join(gitRoot, "not-a-directory");
    await fs.writeFile(gitDir, "file blocks nested managed repo creation", "utf8");
    mockPreparedInstall({ "package.json": "{}" });
    const { result, events } = await installWithSecurityEvents({ spec: demoSpec, gitDir });

    expectFailure(result, "failed to replace managed git plugin repository");
    expect(events).toHaveLength(0);
  });

  it.each([
    {
      code: "security_scan_blocked",
      reason: "blocked by install policy: git installs disabled",
      spec: demoSpec,
      expectedPluginId: "demo",
      outcome: "denied",
    },
    {
      code: "security_scan_failed",
      reason: "install policy unavailable",
      spec: `git:${pathToFileURL(path.resolve("private-plugin")).href}`,
      expectedPluginId: undefined,
      outcome: "error",
    },
    {
      code: undefined,
      reason: "blocked without a terminal code",
      spec: demoSpec,
      expectedPluginId: "demo",
      outcome: "denied",
    },
  ])(
    "reports $outcome preflight without installing dependencies",
    async ({ code, reason, spec, expectedPluginId, outcome }) => {
      mockGitCommands("", "abc123\n");
      preflightPluginGitInstallPolicyMock.mockResolvedValueOnce({
        blocked: {
          reason,
          code,
          installPolicyWarning: {
            reason,
            targetName: "demo",
            targetType: "plugin",
            requestMode: "install",
          },
        },
      });
      const { result, events } = await installWithSecurityEvents({ spec, expectedPluginId });
      expectFailure(result, reason);
      expect(result).toEqual({ ok: false, error: reason, ...(code ? { code } : {}) });
      if (expectedPluginId) {
        expect(runCommandWithTimeoutMock).toHaveBeenCalledTimes(2);
        expect(preflightPluginGitInstallPolicyMock).toHaveBeenCalledWith(
          expect.objectContaining({
            pluginId: "demo",
            requestedSpecifier: demoSpec,
            source: { kind: "git", authority: "third-party", mutable: true, network: true },
            sourcePath: expect.stringContaining(`${path.sep}.openclaw-install-stage-`),
          }),
        );
      }
      expect(validatePackagePluginInstallSourceMock).not.toHaveBeenCalled();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        action: "plugin.audit.failed",
        outcome,
        target: { kind: "plugin", ...(expectedPluginId ? { name: expectedPluginId } : {}) },
        attributes: { source_family: "git", mode: "install" },
      });
      if (!expectedPluginId) {
        expect(events[0]?.target).not.toHaveProperty("name");
      }
    },
  );

  it.each(["a".repeat(40), ""])(
    "requires matching HEAD before policy approval (%s)",
    async (head) => {
      const pin = "b".repeat(40);
      mockGitCommands("", pin, "", head);
      const result = await installPluginFromGitSpec({
        spec: `git:github.com/acme/demo@${pin}`,
        expectedPluginId: "demo",
      });
      expect(result).toMatchObject({
        ok: false,
        error: expect.stringContaining("HEAD does not match"),
      });
      expect(preflightPluginGitInstallPolicyMock).not.toHaveBeenCalled();
    },
  );

  it("reports full commit refs as immutable to install policy", async () => {
    const commit = "0123456789abcdef0123456789abcdef01234567";
    mockGitCommands("", `${commit}\n`, "", `${commit}\n`, "");
    mockSuccessfulPackageInstall();

    const result = await installPluginFromGitSpec({
      spec: `git:github.com/acme/demo@${commit}`,
      expectedPluginId: "demo",
    });

    expect(result.ok).toBe(true);
    expect(preflightPluginGitInstallPolicyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        requestedSpecifier: `git:github.com/acme/demo@${commit}`,
        source: { kind: "git", authority: "third-party", mutable: false, network: true },
      }),
    );
  });

  it.each(["git:github.com/acme/demo", "git:https://token@github.com/acme/demo.git"])(
    "uses credential-free same-filesystem staging for %s (#99885)",
    async (spec) => {
      const gitDir = trackedTempDirs.make("openclaw-git-install-stage-");
      mockPreparedInstall();
      const result = await install({ spec, gitDir });
      expectSuccess(result);

      const cloneDest = cloneDestination();
      const normalizedSpec = spec === demoSpec ? normalizedDemoSpec : spec;
      const persistentRepoDir = expectedGitRepoDir(gitDir, normalizedSpec);
      const cloneParent = await fs.realpath(path.dirname(path.resolve(cloneDest)));
      const targetParent = await fs.realpath(path.dirname(persistentRepoDir));
      expect(cloneParent).toBe(targetParent);
      expect(result.targetDir).toBe(persistentRepoDir);
      expect(result.targetDir).not.toContain("token");
      expect(result.targetDir).not.toContain("github.com");
    },
  );

  it("reviews the final prepared artifact before publishing a deferred git install", async () => {
    const gitDir = trackedTempDirs.make("openclaw-git-consent-stage-");
    mockPreparedInstall({ "index.js": "reviewed capabilities" }, null);
    let reviewedArtifactDir: string | undefined;

    const result = await install(
      requestDeferredPluginInstall({
        gitDir,
        onBeforePluginArtifactCommit: async ({ stagedArtifactDir }) => {
          reviewedArtifactDir = stagedArtifactDir;
          await expect(read(stagedArtifactDir, "index.js")).resolves.toBe("reviewed capabilities");
        },
      }),
    );

    expectSuccess(result);
    expect(reviewedArtifactDir).toBe(firstInstallOptions()?.packageDir);
    expect(
      path.basename(expectDefined(reviewedArtifactDir, "reviewed artifact test invariant")),
    ).toMatch(/^\.openclaw-install-stage-/);
    await expect(read(result.targetDir, "index.js")).resolves.toBe("reviewed capabilities");
    await takePluginInstallTransaction(result)?.commit();
  });

  it("preserves a deferred git consent rejection without publishing its staged artifact", async () => {
    const gitDir = trackedTempDirs.make("openclaw-git-consent-rejection-");
    mockPreparedInstall({}, null);
    const consentRejection = new Error("plugin capabilities require review");

    await expect(
      install(
        requestDeferredPluginInstall({
          gitDir,
          onBeforePluginArtifactCommit: async ({ stagedArtifactDir }) => {
            expect(stagedArtifactDir).toBe(firstInstallOptions()?.packageDir);
            throw consentRejection;
          },
        }),
      ),
    ).rejects.toBe(consentRejection);
    await expect(fs.access(expectedGitRepoDir(gitDir, normalizedDemoSpec))).rejects.toThrow();
  });

  it("keeps dry-run clone staging out of managed state", async () => {
    const caseDir = trackedTempDirs.make("openclaw-git-dry-run-stage-");
    const gitDir = path.join(caseDir, "git");
    mockGitCommands("", "abc123\n");
    validatePackagePluginInstallSourceMock.mockResolvedValue(validatedPackage());

    const result = await install({ gitDir, dryRun: true });

    expect(result.ok).toBe(true);
    const cloneDest = cloneDestination();
    expect(path.relative(gitDir, cloneDest).split(path.sep)[0]).toBe("..");
    await expect(fs.access(gitDir)).rejects.toThrow();
    expect(npmCommandCount()).toBe(0);
  });

  it("redacts authenticated git URLs from command failure details", async () => {
    runCommandWithTimeoutMock.mockResolvedValueOnce({
      code: 1,
      stdout: "",
      stderr:
        "fatal: could not read Username for 'https://token:secret@github.com/acme/demo.git' while retrying https://other:credential@github.com/acme/fallback.git",
    });

    const result = await install({ spec: "git:https://token:secret@github.com/acme/demo.git" });

    expectFailure(result, "failed to clone github.com/acme/demo");
    expect(result.error).toContain("https://***:***@github.com/acme/demo.git");
    expect(result.error).toContain("https://***:***@github.com/acme/fallback.git");
    expect(result.error).not.toMatch(/token|secret|other|credential/);
    expect(validatePackagePluginInstallSourceMock).not.toHaveBeenCalled();
  });

  it("separates requested refs from git options", async () => {
    mockGitCommands("", { code: 1, stderr: "" }, { code: 1, stderr: "" });

    const result = await install({ spec: "git:github.com/acme/demo@--ignore-skip-worktree-bits" });

    expect(result.ok).toBe(false);
    const refProbe = ["git", "rev-parse", "--verify", "--quiet"];
    expect(commandArgvAt(1)).toEqual([...refProbe, "--ignore-skip-worktree-bits^{commit}"]);
    expect(commandArgvAt(2)).toEqual([...refProbe, "origin/--ignore-skip-worktree-bits^{commit}"]);
    expect(validatePackagePluginInstallSourceMock).not.toHaveBeenCalled();
  });

  it("reports a redacted Git origin lookup failure without replacing the checkout", async () => {
    const gitDir = trackedTempDirs.make("openclaw-git-origin-");
    const target = expectedGitRepoDir(gitDir, normalizedDemoSpec);
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, "note"), "keep");
    mockGitCommands("", "origin", "", {
      code: 1,
      stderr: "no remote https://token:secret@example.invalid",
    });
    const result = await install({
      spec: normalizedDemoSpec,
      gitDir,
      mode: "update",
      timeoutMs: 50,
      workTimeoutMs: null,
    });
    expect(runCommandWithTimeoutMock.mock.calls.map(([, options]) => options.timeoutMs)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expectFailure(result, "no remote");
    expect(result.error).not.toContain("secret");
    await expect(read(target, "note")).resolves.toBe("keep");
  });

  it("suggests how to repair an unresolved Git file URL before replacing the checkout", async () => {
    const gitDir = trackedTempDirs.make("openclaw-git-origin-");
    const target = expectedGitRepoDir(gitDir, normalizedDemoSpec);
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, "note"), "keep");
    mockGitCommands("", "origin", "", "file://", "", "", "origin", "", "file://");
    const result = await install({ spec: normalizedDemoSpec, gitDir, mode: "update" });
    expectFailure(result, "Check the checkout path and Git URL rewrites, then retry.");
    await expect(read(target, "note")).resolves.toBe("keep");
  });

  it("keeps the existing managed repo when replacement install fails", async () => {
    const gitDir = trackedTempDirs.make("openclaw-git-install-preserve-");
    const existingRepoDir = expectedGitRepoDir(gitDir, normalizedDemoSpec);
    const markerPath = path.join(existingRepoDir, "existing.txt");
    await fs.mkdir(existingRepoDir, { recursive: true });
    await fs.writeFile(markerPath, "keep");
    const url = "https://github.com/acme/demo.git\n";
    const retired = pathToFileURL(path.join(gitDir, "retired")).href;
    const missing = { code: 1, stderr: "not a repository" };
    mockGitCommands(
      "",
      "upstream",
      "",
      retired,
      "",
      "",
      "origin",
      "",
      url,
      missing,
      missing,
      "",
      "abc123\n",
      {
        code: 1,
        stderr: "npm failed",
      },
    );
    mockSuccessfulPackageInstall();

    const result = await install({ spec: normalizedDemoSpec, gitDir, mode: "update" });

    expectFailure(result, "npm install failed");
    await expect(read(existingRepoDir, "existing.txt")).resolves.toBe("keep");
    expect(scanAndLinkInstalledPackageMock).not.toHaveBeenCalled();
  });
});

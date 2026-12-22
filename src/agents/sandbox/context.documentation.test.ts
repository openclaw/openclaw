import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as packageRoots from "../../infra/openclaw-root.js";
import { withEnvAsync } from "../../test-utils/env.js";
import * as version from "../../version.js";
import { createSandboxedReadTool } from "../agent-tools.read.js";
import { resolveOpenClawReferencePaths } from "../docs-path.js";
import type { CreateSandboxBackendParams, SandboxBackendCommandParams } from "./backend.js";
import * as custody from "./context-custody.test-support.js";

const builtinFactories = vi.hoisted(() => ({ docker: vi.fn(), podman: vi.fn() }));
vi.mock("./docker-backend.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./docker-backend.js")>()),
  createDockerSandboxBackend: builtinFactories.docker,
  createPodmanSandboxBackend: builtinFactories.podman,
}));
vi.mock("./registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./registry.js")>()),
  readRegisteredSandboxRuntimeIds: async () => [],
  updateRegistry: vi.fn(),
}));
// mock-isolation: docs setup is independent of skill discovery and synchronization.
vi.mock("../../skills/loading/workspace-skill-sync.runtime.js", () => ({
  syncWorkspaceSkills: async () => [],
}));

const roots = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.clearAllMocks());

it.each([
  ["docker", false],
  ["podman", false],
  ["docker", true],
] as const)(
  "%s provides readable offline docs (managed read-only: %s)",
  async (backend, managedReadOnly) => {
    const root = roots.make("sandbox-public-docs-");
    const packageRoot = path.join(root, "installed");
    const writePackageFile = async (name: string, content: string) => {
      const target = path.join(packageRoot, name);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, content);
    };
    await writePackageFile(
      "package.json",
      JSON.stringify({
        name: "openclaw",
        files: ["docs/", "!docs/plugins/reference/*.md", "docs/plugins/reference/public.md"],
      }),
    );
    await writePackageFile("docs/docs.json", '{"name":"installed-release-docs"}\n');
    await writePackageFile("docs/guide.md", "PUBLIC_GUIDE\n");
    await writePackageFile("docs/cli/agents.md", "PUBLIC_AGENTS_MANUAL\n");
    await writePackageFile("docs/reference/templates/AGENTS.md", "PUBLIC_TEMPLATE\n");
    await writePackageFile("docs/reference/templates/CLAUDE.MD", "PUBLIC_TEMPLATE_VARIANT\n");
    for (const name of [
      "internal/private.md",
      "AGENTS.md",
      "AGENTS.MD",
      "CLAUDE.md",
      "nested/CLAUDE.MD",
      ".hidden/private.md",
      "plugins/reference/private.md",
    ]) {
      await writePackageFile(`docs/${name}`, "UNPUBLISHED\n");
    }
    await writePackageFile("docs/plugins/reference/public.md", "PUBLIC_PLUGIN\n");
    await writePackageFile("src/private.ts", "PRIVATE_SOURCE\n");
    await fsp.mkdir(path.join(packageRoot, ".git"));
    await fsp.symlink(
      path.join(packageRoot, "src/private.ts"),
      path.join(packageRoot, "docs/escape.md"),
    );
    await fsp.symlink(
      path.join(packageRoot, "src"),
      path.join(packageRoot, "docs/escape-dir"),
      "dir",
    );
    using fixtureResources = new DisposableStack();
    fixtureResources.use(
      vi.spyOn(packageRoots, "resolveOpenClawPackageRoot").mockResolvedValue(packageRoot),
    );
    using build = vi
      .spyOn(version, "resolveRuntimeServiceBuildId")
      .mockReturnValue("fixture-build-a");
    await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
      using stateOwner = new DisposableStack();
      const owner = stateOwner.use(custody.acquireOwner(root));
      const config = custody.createConfig(
        {
          backend,
          workspaceAccess: managedReadOnly ? "ro" : "none",
          workspaceRoot: path.join(root, "sandboxes"),
        },
        {
          agents: { defaults: { skipBootstrap: true } },
          tools: { allow: ["read"] },
          skills: { load: { watch: false } },
        },
      );
      const workspaceDir = path.join(root, "workspace");
      await fsp.mkdir(workspaceDir);
      if (managedReadOnly) {
        const localWorkspace = await import("./local-workspace.js");
        fixtureResources.use(
          vi.spyOn(localWorkspace, "prepareLocalSandboxWorkspace").mockResolvedValue({
            workspaceDir,
            workspaceCwd: workspaceDir,
            assertCurrent: owner.assertCurrent,
            protectRuntimeScope: async () => {},
            retain: () => {
              throw new Error("Unexpected workspace retain");
            },
            provision: async (callback) => callback(),
            checkpoint: async () => {},
            terminate: async () => {},
            [Symbol.dispose]: () => {},
          }),
        );
        fixtureResources.use(
          vi.spyOn(localWorkspace, "bindLocalSandboxWorkspace").mockImplementation(() => {}),
        );
      }
      let containerExists = false;
      builtinFactories[backend].mockImplementation(async (params: CreateSandboxBackendParams) => {
        if (managedReadOnly) {
          expect(params.workspaceSource).toBe("managed-worktree");
          expect(params.cfg.workspaceAccess).toBe("ro");
          expect(params.skillsWorkspaceDir).not.toBe(params.workspaceDir);
        }
        for (const mount of params.readOnlyResourceMounts ?? []) {
          await fsp.access(mount.hostPath);
          if (
            params.cfg.workspaceAccess === "ro" &&
            mount.containerPath.startsWith(`${params.cfg.docker.workdir}/`)
          ) {
            await fsp.access(
              path.join(
                params.workspaceDir,
                path.posix.relative(params.cfg.docker.workdir, mount.containerPath),
              ),
            );
          }
        }
        if (!containerExists) {
          if (process.platform !== "win32") {
            const documentation = params.readOnlyResourceMounts?.find(
              (mount) =>
                mount.containerPath ===
                path.posix.join(params.cfg.docker.workdir, ".openclaw/sandbox-docs"),
            );
            if (documentation) {
              await fsp.chmod(documentation.hostPath, 0o700);
              await fsp.mkdir(path.join(documentation.hostPath, "plugins/reference"), {
                recursive: true,
                mode: 0o700,
              });
            }
          }
          await params.beforeCreate?.();
          containerExists = true;
        }
        return {
          id: backend,
          runtimeId: "synthetic-docs",
          runtimeLabel: "Synthetic docs sandbox",
          workdir: "/workspace",
          buildExecSpec: vi.fn(),
          runShellCommand: async ({ script, args = [] }: SandboxBackendCommandParams) => {
            if (script.includes("LC_ALL=C stat")) {
              const resource = params.readOnlyResourceMounts?.find((mount) =>
                args[0]?.startsWith(mount.containerPath),
              );
              if (!resource) {
                throw new Error("Unexpected metadata request outside documentation resource");
              }
              const name = path.join(
                resource.hostPath,
                path.posix.relative(resource.containerPath, args[0]!),
                args[1]!,
              );
              const stat = await fsp.stat(name);
              return {
                stdout: Buffer.from(`regular file|${stat.size}|${stat.mtime.toISOString()}\n`),
                stderr: Buffer.alloc(0),
                code: 0,
              };
            }
            expect(script).toContain('readlink -n -f -- "$cursor"');
            return { stdout: Buffer.from(`${args[0]}\n`), stderr: Buffer.alloc(0), code: 0 };
          },
        };
      });
      const prepare = () => custody.prepareContext(config, "agent:main:offline-docs", workspaceDir);
      const context = await prepare();
      if (!context?.fsBridge) {
        throw new Error("Expected sandbox filesystem bridge");
      }
      try {
        const references = await resolveOpenClawReferencePaths({
          workspaceDir: context.workspaceDir,
          sandbox: context,
        });
        if (!references.docsPath) {
          throw new Error("Expected readable sandbox documentation");
        }
        expect(references.sourcePath).toBeNull();
        const read = createSandboxedReadTool({
          root: context.workspaceDir,
          bridge: context.fsBridge,
        });
        const readDocs = (name: string) =>
          read.execute("read-docs", { path: `${references.docsPath}/${name}` });
        expect(JSON.stringify(await readDocs("docs.json"))).toContain("installed-release-docs");
        if (backend === "podman") {
          return;
        }
        expect(JSON.stringify(await readDocs("cli/agents.md"))).toContain("PUBLIC_AGENTS_MANUAL");
        expect(JSON.stringify(await readDocs("guide.md"))).toContain("PUBLIC_GUIDE");
        expect(JSON.stringify(await readDocs("reference/templates/AGENTS.md"))).toContain(
          "PUBLIC_TEMPLATE",
        );
        expect(JSON.stringify(await readDocs("reference/templates/CLAUDE.MD"))).toContain(
          "PUBLIC_TEMPLATE_VARIANT",
        );
        expect(JSON.stringify(await readDocs("plugins/reference/public.md"))).toContain(
          "PUBLIC_PLUGIN",
        );
        const staged = context.fsBridge.resolvePath({
          filePath: `${references.docsPath}/docs.json`,
        }).hostPath;
        if (!staged) {
          throw new Error("Expected host-backed documentation");
        }
        const copyRoot = path.dirname(staged);
        if (process.platform !== "win32") {
          for (const directory of [".", "plugins", "plugins/reference"]) {
            expect((await fsp.stat(path.join(copyRoot, directory))).mode & 0o777).toBe(0o755);
          }
          expect((await fsp.stat(staged)).mode & 0o777).toBe(0o644);
        }
        for (const name of [
          "internal/private.md",
          "AGENTS.md",
          "AGENTS.MD",
          "CLAUDE.md",
          "nested/CLAUDE.MD",
          ".hidden/private.md",
          "plugins/reference/private.md",
          "escape.md",
          "escape-dir/private.ts",
        ]) {
          await fsp.access(path.join(copyRoot, name)).then(
            () => {
              throw new Error(`Excluded documentation was copied: ${name}`);
            },
            (error: unknown) => expect(error).toMatchObject({ code: "ENOENT" }),
          );
        }
        await expect(
          read.execute("read-source", { path: path.join(packageRoot, "src/private.ts") }),
        ).rejects.toThrow();
        await expect(
          context.fsBridge.writeFile({
            filePath: `${references.docsPath}/docs.json`,
            data: "changed",
          }),
        ).rejects.toThrow(/read.only/i);
        const directory = await fsp.stat(copyRoot);
        await writePackageFile("docs/guide.md", "UPDATED_GUIDE\n");
        await fsp.unlink(path.join(packageRoot, "docs/plugins/reference/public.md"));
        await fsp.unlink(path.join(packageRoot, "docs/docs.json"));
        using directoryReads = vi.spyOn(fsp, "readdir");
        const warm = await prepare();
        try {
          const corpusRoots = [path.join(packageRoot, "docs"), copyRoot];
          expect(
            directoryReads.mock.calls.filter(([requestedDirectory]) =>
              corpusRoots.some(
                (corpusRoot) =>
                  String(requestedDirectory) === corpusRoot ||
                  String(requestedDirectory).startsWith(`${corpusRoot}${path.sep}`),
              ),
            ),
          ).toEqual([]);
          expect(warm?.readOnlyResourceMounts).toEqual(context.readOnlyResourceMounts);
          expect(
            (await resolveOpenClawReferencePaths({ workspaceDir, sandbox: warm })).docsPath,
          ).toBe(references.docsPath);
          await expect(
            warm?.fsBridge?.readFile({ filePath: `${references.docsPath}/docs.json` }),
          ).resolves.toEqual(Buffer.from('{"name":"installed-release-docs"}\n'));
          expect(JSON.stringify(await readDocs("guide.md"))).toContain("PUBLIC_GUIDE");
          expect(JSON.stringify(await readDocs("plugins/reference/public.md"))).toContain(
            "PUBLIC_PLUGIN",
          );
        } finally {
          warm?.[Symbol.dispose]?.();
        }
        await writePackageFile("docs/docs.json", '{"name":"installed-release-docs"}\n');
        containerExists = false;
        const refreshed = await prepare();
        try {
          expect((await fsp.stat(copyRoot)).ino).toBe(directory.ino);
          expect(JSON.stringify(await readDocs("guide.md"))).toContain("UPDATED_GUIDE");
          await expect(readDocs("plugins/reference/public.md")).rejects.toThrow();
        } finally {
          refreshed?.[Symbol.dispose]?.();
        }
        build.mockReturnValue("fixture-build-b");
        containerExists = false;
        const nextBuild = await prepare();
        try {
          const nextBridge = nextBuild?.fsBridge;
          if (!nextBridge) {
            throw new Error("Expected documentation for the next build");
          }
          expect(
            nextBridge.resolvePath({ filePath: `${references.docsPath}/docs.json` }).hostPath,
          ).not.toBe(staged);
          expect(
            (await nextBridge.readFile({ filePath: `${references.docsPath}/guide.md` })).toString(),
          ).toBe("UPDATED_GUIDE\n");
        } finally {
          nextBuild?.[Symbol.dispose]?.();
        }
        await fsp.unlink(path.join(packageRoot, "docs/docs.json"));
        containerExists = false;
        const withoutDocs = await prepare();
        try {
          expect(
            (await resolveOpenClawReferencePaths({ workspaceDir, sandbox: withoutDocs })).docsPath,
          ).toBeNull();
        } finally {
          withoutDocs?.[Symbol.dispose]?.();
        }
      } finally {
        context[Symbol.dispose]?.();
      }
    });
  },
);

it("does not give automatic docs to a custom backend with resource-mount support", async () => {
  const backend = "docker";
  const root = roots.make("sandbox-docs-custom-backend-");
  const { registerSandboxBackend } = await import("./backend.js");
  const factory = vi.fn(async (params: CreateSandboxBackendParams) => {
    expect(params.beforeCreate).toBeUndefined();
    expect(
      params.readOnlyResourceMounts?.some(
        (mount) =>
          mount.containerPath ===
          path.posix.join(params.cfg.docker.workdir, ".openclaw/sandbox-docs"),
      ),
    ).not.toBe(true);
    return {
      id: backend,
      runtimeId: "synthetic-custom-docs",
      runtimeLabel: "Synthetic custom sandbox",
      workdir: "/workspace",
      buildExecSpec: vi.fn(),
      runShellCommand: vi.fn(),
    };
  });
  using registration = new DisposableStack();
  registration.defer(
    registerSandboxBackend(backend, { factory, capabilities: { readOnlyResourceMounts: true } }),
  );
  await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
    using stateOwner = new DisposableStack();
    stateOwner.use(custody.acquireOwner(root));
    const config = custody.createConfig(
      { backend, workspaceAccess: "none", workspaceRoot: path.join(root, "sandboxes") },
      { agents: { defaults: { skipBootstrap: true } }, skills: { load: { watch: false } } },
    );
    const workspaceDir = path.join(root, "workspace");
    await fsp.mkdir(workspaceDir);
    const context = await custody.prepareContext(config, "agent:main:custom-docs", workspaceDir);
    try {
      expect(factory).toHaveBeenCalledTimes(1);
      expect(builtinFactories[backend]).not.toHaveBeenCalled();
    } finally {
      context?.[Symbol.dispose]?.();
    }
  });
});

it("includes offline docs in the finalized temporary-exec Docker mount plan", async () => {
  const root = roots.make("sandbox-docs-temp-exec-");
  const packageRoot = path.join(root, "installed");
  await fsp.mkdir(path.join(packageRoot, "docs"), { recursive: true });
  await fsp.writeFile(
    path.join(packageRoot, "package.json"),
    JSON.stringify({ name: "openclaw", files: ["docs/"] }),
  );
  await fsp.writeFile(
    path.join(packageRoot, "docs/docs.json"),
    '{"name":"installed-release-docs"}\n',
  );
  const stateDir = path.join(root, "temp-state");
  const reusableRoot = path.join(root, "reusable-state");
  const workspaceDir = path.join(root, "workspace");
  await Promise.all([
    fsp.mkdir(stateDir, { recursive: true }),
    fsp.mkdir(reusableRoot, { recursive: true }),
    fsp.mkdir(workspaceDir, { recursive: true }),
  ]);

  const paths = await import("../../config/paths.js");
  const persistentTarget = await import("./docker-persistent-target.js");
  const mountSource = await import("./docker-mount-source.js");
  const lifetime = new AsyncDisposableStack();
  using fixtureResources = new DisposableStack();
  fixtureResources.use(
    vi.spyOn(packageRoots, "resolveOpenClawPackageRoot").mockResolvedValue(packageRoot),
  );
  fixtureResources.use(
    vi.spyOn(persistentTarget, "captureDockerPersistentTarget").mockResolvedValue({
      kind: "docker",
      endpoint: "unix:///var/run/docker.sock",
      daemonId: "daemon-fixture",
    }),
  );
  fixtureResources.use(
    vi.spyOn(mountSource, "resolveDockerSourceNamespace").mockResolvedValue(undefined),
  );
  let capturedMountPlanBinds: string[] | undefined;
  let capturedDocsHostPath: string | undefined;
  builtinFactories.docker.mockImplementation(
    async (
      params: CreateSandboxBackendParams,
      _authority?: unknown,
      _githubIdentity?: unknown,
      _guard?: unknown,
      preparedDocker?: { temporarySkills?: { mountPlan?: { binds: string[] } } },
    ) => {
      const documentation = params.readOnlyResourceMounts?.find(
        (mount) =>
          mount.containerPath ===
          path.posix.join(params.cfg.docker.workdir, ".openclaw/sandbox-docs"),
      );
      capturedDocsHostPath = documentation?.hostPath;
      capturedMountPlanBinds = preparedDocker?.temporarySkills?.mountPlan?.binds;
      return {
        id: "docker",
        runtimeId: "synthetic-temp-exec-docs",
        runtimeLabel: "Synthetic temporary exec sandbox",
        workdir: "/workspace",
        buildExecSpec: vi.fn(),
        runShellCommand: vi.fn(),
      };
    },
  );

  await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
    paths.pinRuntimePaths(
      { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      {
        stateDir: reusableRoot,
        lifetime,
      },
    );
    try {
      using stateOwner = new DisposableStack();
      stateOwner.use(custody.acquireOwner(stateDir));
      const config = custody.createConfig(
        {
          backend: "docker",
          scope: "agent",
          workspaceAccess: "rw",
          workspaceRoot: path.join(root, "sandboxes"),
          browser: { enabled: false },
        },
        {
          agents: { defaults: { skipBootstrap: true } },
          skills: { load: { watch: false } },
        },
      );
      const context = await custody.prepareContext(
        config,
        "agent:main:temp-exec-docs",
        workspaceDir,
      );
      try {
        expect(capturedDocsHostPath).toBeTruthy();
        expect(capturedMountPlanBinds).toBeDefined();
        expect(
          capturedMountPlanBinds?.some((bind) =>
            bind.startsWith(`${capturedDocsHostPath}:/workspace/.openclaw/sandbox-docs:ro`),
          ),
        ).toBe(true);
      } finally {
        context?.[Symbol.dispose]?.();
      }
    } finally {
      await lifetime.disposeAsync();
      paths.pinRuntimePaths();
    }
  });
});

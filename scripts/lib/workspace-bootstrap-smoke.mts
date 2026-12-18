import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

export const WORKSPACE_TEMPLATE_PACK_PATHS: readonly string[] = [
  "docs/reference/templates/AGENTS.md",
  "docs/reference/templates/SOUL.md",
  "docs/reference/templates/IDENTITY.md",
  "docs/reference/templates/USER.md",
  "docs/reference/templates/BOOTSTRAP.md",
];

const REQUIRED_BOOTSTRAP_WORKSPACE_FILES = WORKSPACE_TEMPLATE_PACK_PATHS.map((file) =>
  basename(file),
);

const WORKSPACE_BOOTSTRAP_SMOKE_TIMEOUT_MS = 15_000;
const SAFE_UNIX_SMOKE_PATH = "/usr/bin:/bin";

export function createWorkspaceBootstrapSmokeEnv(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const allowlistedEnvEntries = [
    "TMPDIR",
    "TMP",
    "TEMP",
    "SystemRoot",
    "ComSpec",
    "PATHEXT",
    "WINDIR",
  ];
  const windowsRoot = env.SystemRoot ?? env.WINDIR ?? "C:\\Windows";
  const nodeBinDir = dirname(process.execPath);
  const safePath =
    process.platform === "win32"
      ? `${nodeBinDir};${windowsRoot}\\System32;${windowsRoot}`
      : `${nodeBinDir}:${SAFE_UNIX_SMOKE_PATH}`;

  return {
    ...Object.fromEntries(
      allowlistedEnvEntries.flatMap((key) => {
        const value = env[key];
        return typeof value === "string" && value.length > 0 ? [[key, value]] : [];
      }),
    ),
    PATH: safePath,
    HOME: homeDir,
    USERPROFILE: homeDir,
    OPENCLAW_HOME: homeDir,
    OPENCLAW_NO_ONBOARD: "1",
    OPENCLAW_SUPPRESS_NOTES: "1",
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    OPENCLAW_DISABLE_BUNDLED_ENTRY_SOURCE_FALLBACK: "1",
    AWS_EC2_METADATA_DISABLED: "true",
    AWS_SHARED_CREDENTIALS_FILE: join(homeDir, ".aws", "credentials"),
    AWS_CONFIG_FILE: join(homeDir, ".aws", "config"),
    ...overrides,
  };
}

function collectMissingBootstrapWorkspaceFiles(workspaceDir: string): string[] {
  return REQUIRED_BOOTSTRAP_WORKSPACE_FILES.filter(
    (filename) => !existsSync(join(workspaceDir, filename)),
  );
}

export function runInstalledWorkspaceBootstrapSmoke(params: { packageRoot: string }): void {
  const started = performance.now();
  const tempRoot = mkdtempSync(join(tmpdir(), "openclaw-workspace-bootstrap-smoke-"));
  const homeDir = join(tempRoot, "home");
  const cwd = join(tempRoot, "cwd");

  const workspaceDir = join(cwd, "workspace");
  try {
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const childStarted = performance.now();
    console.error(
      `[workspace-bootstrap] setupMs=${Math.round(childStarted - started)} arch=${process.arch} node=${process.version}`,
    );
    const child = spawnSync(
      process.execPath,
      [
        join(params.packageRoot, "openclaw.mjs"),
        "agents",
        "add",
        "workspace-bootstrap-smoke",
        "--non-interactive",
        "--workspace",
        workspaceDir,
        "--json",
      ],
      {
        cwd,
        encoding: "utf8",
        maxBuffer: 1024 * 1024 * 16,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: WORKSPACE_BOOTSTRAP_SMOKE_TIMEOUT_MS,
        env: createWorkspaceBootstrapSmokeEnv(process.env, homeDir),
      },
    );
    const childMs = Math.round(performance.now() - childStarted);
    const errorCode = child.error && "code" in child.error ? String(child.error.code) : "none";
    console.error(
      `[workspace-bootstrap] childMs=${childMs} status=${child.status ?? "none"} signal=${child.signal ?? "none"} error=${errorCode}`,
    );
    if (child.error || child.status !== 0 || child.signal) {
      const reason = child.error?.message ?? `exit ${child.status ?? child.signal}`;
      const details = [reason, child.stdout?.trim(), child.stderr?.trim()]
        .filter(Boolean)
        .join(" | ");
      throw new Error(`installed workspace bootstrap failed: ${details}`, { cause: child.error });
    }

    const verifyStarted = performance.now();
    const missingFiles = collectMissingBootstrapWorkspaceFiles(workspaceDir);
    console.error(
      `[workspace-bootstrap] verifyMs=${Math.round(performance.now() - verifyStarted)} missing=${missingFiles.length}`,
    );
    if (missingFiles.length > 0) {
      throw new Error(
        `installed workspace bootstrap did not create required files in ${workspaceDir}: ${missingFiles.join(", ")}`,
      );
    }
  } finally {
    const cleanupStarted = performance.now();
    try {
      rmSync(tempRoot, { force: true, recursive: true });
    } catch {
      console.error("[workspace-bootstrap] cleanup failed");
    }
    console.error(
      `[workspace-bootstrap] cleanupMs=${Math.round(performance.now() - cleanupStarted)}`,
    );
  }
}

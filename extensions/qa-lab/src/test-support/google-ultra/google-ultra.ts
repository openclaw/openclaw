import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { runUtf8CommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import {
  QA_GOOGLE_ULTRA_ADMITTED_STATE_DIR,
  QA_GOOGLE_ULTRA_LIVE_MODEL,
  QA_GOOGLE_ULTRA_LOCAL_CLI_REQUIRED,
} from "../../google-ultra-admission.js";
import { resolveQaNodeExecPath } from "../../node-exec.js";
import type { QaGoogleUltraProof } from "./google-ultra-proof.js";

function within(root: string, target: string) {
  const relative = path.relative(root, target);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))
  );
}

export async function proveGoogleUltraOAuthTurn(
  env: { providerMode: string; primaryModel: string; repoRoot: string; outputDir: string },
  signal: AbortSignal,
): Promise<QaGoogleUltraProof> {
  const sourceRoot = path.resolve(fileURLToPath(new URL("../../../../../", import.meta.url)));
  if (
    env.providerMode !== "live-frontier" ||
    env.primaryModel !== QA_GOOGLE_ULTRA_LIVE_MODEL ||
    path.resolve(env.repoRoot) !== sourceRoot
  ) {
    throw new Error(
      "Google AI Ultra proof requires the selected live source QA worker and exact Gemini model.",
    );
  }
  const selected = process.env[QA_GOOGLE_ULTRA_ADMITTED_STATE_DIR];
  if (!selected) {
    throw new Error(QA_GOOGLE_ULTRA_LOCAL_CLI_REQUIRED);
  }
  const tempParent = resolvePreferredOpenClawTmpDir();
  const state = await (async () => {
    if (!path.isAbsolute(selected) || !process.getuid) {
      return undefined;
    }
    try {
      const canonical = await fs.realpath(selected);
      const stat = await fs.stat(canonical);
      const excludedRoots = await Promise.all(
        [env.repoRoot, env.outputDir, tempParent].map(async (root) =>
          fs.realpath(root).catch(() => path.resolve(root)),
        ),
      );
      return canonical === path.resolve(selected) &&
        stat.isDirectory() &&
        stat.uid === process.getuid() &&
        (stat.mode & 0o777) === 0o700 &&
        !excludedRoots.some((root) => within(root, canonical) || within(canonical, root))
        ? canonical
        : undefined;
    } catch {
      return undefined;
    }
  })();
  if (!state) {
    throw new Error(
      "Google AI Ultra live QA needs an approved same-host state directory (0700) outside the checkout and QA artifacts.",
    );
  }
  let scratch: string | undefined;
  let code: number | null = null;
  let settled = false;
  try {
    scratch = await fs.mkdtemp(path.join(tempParent, "google-ultra-"));
    const config = path.join(scratch, "openclaw.json");
    await fs.writeFile(config, "{}\n", { mode: 0o600 });
    const node = await resolveQaNodeExecPath();
    const result = await runUtf8CommandWithTimeout(
      [
        node,
        "--import",
        path.join(env.repoRoot, "scripts/tsx.mjs"),
        path.join(env.repoRoot, "scripts/qa/google-ultra-oauth-worker.ts"),
        scratch,
      ],
      {
        cwd: env.repoRoot,
        baseEnv: {},
        env: {
          PATH: [path.dirname(node), "/usr/bin", "/bin"].join(path.delimiter),
          HOME: scratch,
          TMPDIR: scratch,
          LANG: "C.UTF-8",
          OPENCLAW_DEV_SOURCE_ROOT: env.repoRoot,
          OPENCLAW_STATE_DIR: state,
          OPENCLAW_CONFIG_PATH: config,
        },
        signal,
        timeoutMs: resolveTimeoutMs("plugin.qa-lab.google-proof-command", 150_000),
        killProcessTree: true,
        requireProcessTreeExtinction: true,
        outputCapture: "discard",
      },
    );
    settled = result.cleanup !== "uncertain";
    if (settled && result.termination === "exit" && !signal.aborted) {
      code = result.code;
    }
  } catch {
    // Do not propagate process diagnostics or paths to scenario evidence.
  } finally {
    if (scratch && settled) {
      await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  }
  if (code === 0) {
    return { refreshedSelectedOAuthProfile: true, sameProfileTextTurn: true };
  }
  throw new Error(
    code === 20
      ? "Google AI Ultra QA could not own a single usable same-host OAuth profile. Ask the credential owner to restore it on the approved worker."
      : code === 21
        ? "Google AI Ultra QA could not prove a persisted forced refresh."
        : code === 22
          ? "Google AI Ultra QA could not prove a plan-only Gemini text turn."
          : "Google AI Ultra QA proof did not complete safely.",
  );
}

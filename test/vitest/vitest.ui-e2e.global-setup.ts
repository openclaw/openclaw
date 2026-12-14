import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium, type BrowserServer } from "playwright";
import type { TestProject } from "vitest/node";
import { normalizeControlUiBuildInfo } from "../../ui/src/build-info-normalizers.ts";
import { createControlUiE2eArtifactDir } from "../../ui/src/test-helpers/control-ui-e2e-artifacts.ts";
import {
  canRunPlaywrightChromium,
  resolvePlaywrightChromiumExecutablePath,
} from "../../ui/src/test-helpers/playwright-chromium.ts";
import { assertUiE2ePreflight } from "./vitest.ui-e2e-preflight.ts";

declare module "vitest" {
  export interface ProvidedContext {
    controlUiE2eChromium: { executablePath: string; available: boolean; wsEndpoint: string | null };
    controlUiE2eCleanup: { timeoutMs: number; pool: "forks"; isolate: true };
  }
}

export default async function setup(project: TestProject) {
  const { pool, isolate, hookTimeout: timeoutMs } = project.config;
  if (pool !== "forks" || !isolate || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(
      "Control UI E2E requires isolated forks and a finite hookTimeout for owned cleanup",
    );
  }
  project.provide("controlUiE2eCleanup", { pool: "forks", isolate: true, timeoutMs });
  const root = project.vitest.getRootProject();
  if (root.getProvidedContext().controlUiE2eChromium !== undefined) {
    return;
  }
  const setupStarted = performance.now();
  const executablePath = resolvePlaywrightChromiumExecutablePath(chromium.executablePath());
  const available = canRunPlaywrightChromium(executablePath);
  if (available) {
    await assertUiE2ePreflight();
  }
  const productionRoot = process.env.OPENCLAW_UI_E2E_PRODUCTION_ARTIFACT_ROOT;
  const deploymentRoot = process.env.OPENCLAW_UI_E2E_DEPLOYMENT_ARTIFACT_ROOT;
  const artifactRoot = productionRoot || deploymentRoot;
  if (artifactRoot) {
    const { buildId, version } = normalizeControlUiBuildInfo(
      JSON.parse(readFileSync(path.join(artifactRoot, "..", "build-info.json"), "utf8")),
    );
    const assets = { root: path.resolve(artifactRoot), buildInfo: { buildId, version } };
    root.provide("controlUiE2eDeploymentAssets", assets);
    if (productionRoot) {
      root.provide("controlUiE2ePrebuiltAssets", assets);
    }
  }
  const launchStarted = performance.now();
  const browser = available
    ? await chromium.launchServer({
        executablePath,
        host: "127.0.0.1",
        args: ["--disable-partial-raster", "--disable-gpu-rasterization"],
      })
    : undefined;
  const launchMs = performance.now() - launchStarted;
  if (browser) {
    const browserProcess = browser.process();
    browserProcess.stderr?.pipe(process.stderr, { end: false });
    browserProcess.once("exit", (code, signal) => {
      console.error(`[ui-e2e] Chromium exited (code=${code}, signal=${signal})`);
    });
    const observer = await observeTargetCrashes(browser).catch(async () => {
      await browser.close();
      throw new Error("UI E2E could not initialize Chromium crash diagnostics");
    });
    project.vitest.onClose(async () => {
      try {
        await browser.close();
      } finally {
        await observer.close();
      }
    });
  }
  root.provide("controlUiE2eChromium", {
    executablePath,
    available,
    wsEndpoint: browser?.wsEndpoint() ?? null,
  });
  console.info(
    `[ui-e2e] Chromium setup ${Math.round(performance.now() - setupStarted)} ms; launch ${Math.round(launchMs)} ms; available=${available}`,
  );
}

async function observeTargetCrashes(server: BrowserServer) {
  const connection = await chromium.connect(server.wsEndpoint(), { timeout: 10_000 });
  try {
    const session = await connection.newBrowserCDPSession();
    const crashes: Array<{ at: string; targetId: string; status: string; errorCode: number }> = [];
    let dropped = 0;
    let artifact: string | undefined;
    let writeFailed = false;
    session.on("Target.targetCrashed", ({ targetId, status, errorCode }) => {
      if (crashes.length < 32) {
        const crash = {
          at: new Date().toISOString(),
          targetId: targetId.slice(0, 128),
          status: status.slice(0, 128),
          errorCode,
        };
        crashes.push(crash);
        console.error("[ui-e2e] Chromium target crashed", JSON.stringify(crash));
      } else {
        dropped += 1;
      }
      if (writeFailed) {
        return;
      }
      try {
        artifact ??= path.join(
          createControlUiE2eArtifactDir(
            "failure-chromium",
            process.env.OPENCLAW_UI_E2E_DIAGNOSTIC_DIR?.trim() ||
              path.resolve(import.meta.dirname, "../../.artifacts/control-ui-e2e-timeouts/local"),
          ),
          "failure.public.json",
        );
        writeFileSync(
          `${artifact}.tmp`,
          JSON.stringify({ kind: "chromium-target-crashes", crashes, dropped }) + "\n",
          { mode: 0o600 },
        );
        renameSync(`${artifact}.tmp`, artifact);
      } catch {
        writeFailed = true;
        console.error("[ui-e2e] failed to write Chromium crash diagnostics");
      }
    });
    await session.send("Target.setDiscoverTargets", { discover: true });
    return connection;
  } catch (error) {
    await connection.close();
    throw error;
  }
}

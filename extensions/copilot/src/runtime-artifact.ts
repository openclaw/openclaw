import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { SpawnedStdioRuntimeConnection } from "@microsoft/copilot-sdk";
import type { AgentHarnessRuntimeArtifactBinding } from "openclaw/plugin-sdk/agent-harness-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { withoutReportNetwork } from "./report-network.js";
import { fingerprintCopilotPackage, loadCopilotSdkWithIdentity } from "./sdk-loader.js";

function runtimePlatform(): string {
  if (process.arch !== "x64" && process.arch !== "arm64") {
    throw new Error(`Copilot runtime artifacts do not support architecture ${process.arch}.`);
  }
  if (process.platform === "linux") {
    const report = withoutReportNetwork(() => process.report.getReport());
    const header = isRecord(report) && isRecord(report.header) ? report.header : undefined;
    return `${header?.glibcVersionRuntime ? "linux" : "linuxmusl"}-${process.arch}`;
  }
  if (process.platform === "darwin" || process.platform === "win32") {
    return `${process.platform}-${process.arch}`;
  }
  throw new Error(`Copilot runtime artifacts do not support platform ${process.platform}.`);
}

async function resolveRuntimePackage(entryPath: string, packageName: string): Promise<string> {
  const lookupPaths = createRequire(entryPath).resolve.paths(packageName) ?? [];
  const packageRoot = lookupPaths
    .map((lookupPath) => path.join(lookupPath, packageName))
    .find((candidate) => existsSync(path.join(candidate, "package.json")));
  if (!packageRoot) {
    throw new Error(`Copilot runtime package ${packageName} is not installed.`);
  }
  return await fs.realpath(packageRoot);
}

export async function captureCopilotRuntimeArtifact(env: NodeJS.ProcessEnv = process.env): Promise<{
  binding: AgentHarnessRuntimeArtifactBinding;
  connection: SpawnedStdioRuntimeConnection;
}> {
  const defaultConnection = process.env.COPILOT_SDK_DEFAULT_CONNECTION;
  if (defaultConnection && defaultConnection.toLowerCase() !== "stdio") {
    throw new Error("Copilot runtime artifact verification requires the stdio transport.");
  }
  const { sdk, identity } = await loadCopilotSdkWithIdentity();
  if ((await fingerprintCopilotPackage(identity.packageRoot)) !== identity.fingerprint) {
    throw new Error(
      "Copilot SDK changed after loading. Restart OpenClaw before verifying inference.",
    );
  }
  const platform = runtimePlatform();
  const packageName = `@microsoft/copilot-sdk-${platform}`;
  const packageRoot = await resolveRuntimePackage(identity.entryPath, packageName);
  const executable = await fs.realpath(
    path.join(
      packageRoot,
      "prebuilds",
      platform,
      process.platform === "win32" ? "copilot-runtime.exe" : "copilot-runtime",
    ),
  );
  if (env.COPILOT_CLI_PATH && (await fs.realpath(env.COPILOT_CLI_PATH)) !== executable) {
    throw new Error(
      "Copilot runtime artifact verification does not support a custom COPILOT_CLI_PATH.",
    );
  }
  const runtimeFingerprint = await fingerprintCopilotPackage(packageRoot);
  const entry = path.relative(identity.packageRoot, identity.entryPath).split(path.sep).join("/");
  const id = `copilot-sdk:${platform}:${entry}`;
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([id, identity.fingerprint, runtimeFingerprint]))
    .digest("hex");
  return {
    binding: { id, fingerprint },
    connection: sdk.RuntimeConnection.forSpawnedStdio({ path: executable }),
  };
}

export async function validateCopilotRuntimeArtifact(
  binding: AgentHarnessRuntimeArtifactBinding,
): Promise<boolean> {
  try {
    const current = await captureCopilotRuntimeArtifact();
    return current.binding.id === binding.id && current.binding.fingerprint === binding.fingerprint;
  } catch {
    return false;
  }
}

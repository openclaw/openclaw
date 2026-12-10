import { execFileSync } from "node:child_process";
import { resolveRelayAuthRelease } from "../extensions/browser/scripts/relay-auth-release.mjs";
import { resolveQualifiedBrowserRelayAuth } from "./release-qualification-admission.mjs";

export function resolveBrowserRelayAuthBuild(env = process.env, repoRoot = process.cwd()) {
  const qualified = env.OPENCLAW_BROWSER_RELAY_AUTH_QUALIFIED;
  const rehearsal = env.OPENCLAW_BROWSER_RELAY_AUTH_RELEASE;
  if (!qualified) {
    return resolveRelayAuthRelease(
      rehearsal,
      env.OPENCLAW_BUILD_TIMESTAMP,
      env.OPENCLAW_CONTROL_UI_RELEASE_BUILD === "1",
    );
  }
  if (rehearsal) {
    throw new Error("Browser relay qualified and rehearsal inputs are mutually exclusive");
  }
  const candidateSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const { descriptor, inputs, qualificationSha, workflowRef } = JSON.parse(qualified);
  return resolveQualifiedBrowserRelayAuth({
    repository: "openclaw/openclaw",
    candidateSha,
    descriptor,
    inputs,
    qualificationSha,
    workflowRef,
  });
}

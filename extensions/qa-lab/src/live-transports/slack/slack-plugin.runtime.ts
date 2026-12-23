import { loadQaRunnerBundledPluginTestApi } from "openclaw/plugin-sdk/qa-runner-runtime";

type SlackQaRuntime = typeof import("@openclaw/slack/test-api.js");

let cachedSlackQaRuntime: SlackQaRuntime | undefined;

export function loadSlackQaRuntime(): SlackQaRuntime {
  cachedSlackQaRuntime ??= loadQaRunnerBundledPluginTestApi<SlackQaRuntime>("slack");
  return cachedSlackQaRuntime;
}

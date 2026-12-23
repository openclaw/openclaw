import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveChannelAccountEnabled } from "./account-configuration.js";
import { describeChannelAccount } from "./account-resolution.js";
import {
  getCredentialUnavailableDiagnostics,
  hasConfiguredUnavailableCredentialStatus,
} from "./account-snapshot-fields.js";
import type { AnyChannelPlugin } from "./plugins/types.plugin.js";

export type ChannelAccountReadiness =
  | { state: "disabled" }
  | {
      state: "credential-unavailable";
      diagnostics: ReturnType<typeof getCredentialUnavailableDiagnostics>;
    }
  | { state: "unconfigured"; credentialUnresolved: boolean }
  | { state: "unlinked"; linked: false | undefined }
  | { state: "ready"; linked: true | undefined };

type ReadinessStage = "describe" | "is-configured" | "is-linked";

/** Decides whether the Gateway can start a resolved channel account. */
export async function resolveChannelAccountReadiness(params: {
  plugin: AnyChannelPlugin;
  account: unknown;
  cfg: OpenClawConfig;
  /** Last observed link state, for channels that do not report one. */
  readLastLinked?: () => boolean | undefined;
  /** Wraps each plugin call, for timing and cancellation. */
  runStage?: <T>(stage: ReadinessStage, run: () => T | Promise<T>) => Promise<T>;
  onConfigured?: () => void;
}): Promise<ChannelAccountReadiness> {
  const { plugin, account, cfg } = params;
  const { isConfigured, isLinked } = plugin.config;
  const runStage = params.runStage ?? (async (_stage, run) => await run());
  const described = await runStage("describe", () =>
    describeChannelAccount({ plugin, account, cfg }),
  );
  if (!resolveChannelAccountEnabled({ plugin, account, cfg })) {
    return { state: "disabled" };
  }
  const diagnostics = getCredentialUnavailableDiagnostics(account);
  if (diagnostics.length > 0) {
    return { state: "credential-unavailable", diagnostics };
  }
  if (
    isConfigured &&
    !(await runStage("is-configured", () => isConfigured.call(plugin.config, account, cfg)))
  ) {
    return {
      state: "unconfigured",
      credentialUnresolved: hasConfiguredUnavailableCredentialStatus(account),
    };
  }
  params.onConfigured?.();
  if (isLinked) {
    const link = await runStage("is-linked", () => isLinked.call(plugin.config, account, cfg));
    return link === "linked"
      ? { state: "ready", linked: true }
      : { state: "unlinked", linked: link === "not-linked" ? false : undefined };
  }
  const linked = described?.linked ?? params.readLastLinked?.();
  return linked === false
    ? { state: "unlinked", linked }
    : { state: "ready", linked: linked === true ? true : undefined };
}

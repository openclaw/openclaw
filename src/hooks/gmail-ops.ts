import { randomBytes } from "node:crypto";
import { redactSensitiveUrl } from "@openclaw/net-policy/redact-sensitive-url";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { stylePromptMessage } from "../../packages/terminal-core/src/prompt-style.js";
import { formatCliCommand } from "../cli/command-format.js";
import {
  captureRuntimeConfigAsyncReader,
  type OpenClawConfig,
  CONFIG_PATH,
  readConfigFileSnapshot,
  replaceConfigFile,
  resolveGatewayPort,
  validateConfigObjectWithPlugins,
} from "../config/config.js";
import { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { maskToken } from "../logging/redact-mask.js";
import { formatCommandResult } from "../process/command-error.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { displayPath } from "../utils.js";
import { inspectGog, inspectGogUpgrade, upgradeGog, type GogInspection } from "./gmail-gog.js";
import {
  ensureDependency,
  ensureGcloudAuth,
  ensureSubscription,
  ensureTailscaleEndpoint,
  ensureTopic,
  resolveProjectIdFromGogCredentials,
  runGcloud,
} from "./gmail-setup-utils.js";
import { startGmailWatcherService, stopGmailWatcher } from "./gmail-watcher.js";
import {
  buildDefaultHookUrl,
  buildGogWatchStartArgs,
  buildTopicPath,
  DEFAULT_GMAIL_LABEL,
  DEFAULT_GMAIL_MAX_BYTES,
  DEFAULT_GMAIL_RENEW_MINUTES,
  DEFAULT_GMAIL_SERVE_BIND,
  DEFAULT_GMAIL_SERVE_PORT,
  DEFAULT_GMAIL_SUBSCRIPTION,
  DEFAULT_GMAIL_TOPIC,
  GMAIL_INSECURE_TOKEN_ARGS_WARNING,
  type GmailHookOverrides,
  mergeHookPresets,
  normalizeHooksPath,
  normalizeServePath,
  parseTopicPath,
  resolveGmailHookRuntimeConfig,
} from "./gmail.js";

type GmailCommonOptions = Omit<
  GmailHookOverrides,
  "account" | "serveBind" | "servePort" | "servePath" | "tailscaleMode"
> & {
  bind?: string;
  port?: number;
  path?: string;
  tailscale?: GmailHookOverrides["tailscaleMode"];
};

export type GmailSetupOptions = GmailCommonOptions & {
  account: string;
  project?: string;
  pushEndpoint?: string;
  json?: boolean;
};

export type GmailRunOptions = GmailCommonOptions & {
  account?: string;
};

const DEFAULT_GMAIL_TOPIC_IAM_MEMBER = "serviceAccount:gmail-api-push@system.gserviceaccount.com";

async function offerGogUpgrade(
  inspection: GogInspection,
  signal?: AbortSignal,
): Promise<GogInspection> {
  if (inspection.support === "supported" || !process.stdin.isTTY || !process.stdout.isTTY) {
    return inspection;
  }
  const upgrade = await inspectGogUpgrade(inspection, { signal });
  signal?.throwIfAborted();
  if (!upgrade.eligible) {
    defaultRuntime.error(`Gog automatic upgrade unavailable: ${upgrade.reason}`);
    return inspection;
  }
  const { confirm, isCancel } = await import("@clack/prompts");
  const answer = await confirm({
    message: stylePromptMessage(
      "Upgrade Gog with Homebrew to keep Gmail watcher tokens out of process arguments?",
    ),
    initialValue: true,
    signal,
  });
  signal?.throwIfAborted();
  if (isCancel(answer)) {
    throw new Error("Gmail setup cancelled");
  }
  if (!answer) {
    return await inspectGog({ signal });
  }
  const result = await upgradeGog(upgrade, { signal });
  defaultRuntime.error(result.message);
  return result.inspection;
}

export async function runGmailSetup(opts: GmailSetupOptions) {
  await ensureDependency("gcloud", ["--cask", "gcloud-cli"]);
  await ensureDependency("gog", ["gogcli"]);
  const signal = getAsyncWorkSignal();
  const inspectedGog = await inspectGog({ signal });
  const gog = opts.json ? inspectedGog : await offerGogUpgrade(inspectedGog, signal);
  if (!gog.executable) {
    throw new Error("gog binary not found; install Gog and retry Gmail setup");
  }
  if (gog.support !== "supported") {
    defaultRuntime.error(
      `${gog.support === "indeterminate" ? "Could not verify Gog token environment support. " : "Selected Gog lacks token environment support. "}${GMAIL_INSECURE_TOKEN_ARGS_WARNING}`,
    );
  }
  if (opts.tailscale !== "off" && !opts.pushEndpoint) {
    await ensureDependency("tailscale", ["tailscale"]);
  }

  await ensureGcloudAuth();

  const configSnapshot = await readConfigFileSnapshot();
  if (!configSnapshot.valid) {
    throw new Error(`Config invalid: ${CONFIG_PATH}`);
  }

  const baseConfig = configSnapshot.config;
  const hooksPath = normalizeHooksPath(baseConfig.hooks?.path);
  const hookToken = opts.hookToken ?? baseConfig.hooks?.token ?? randomBytes(24).toString("hex");
  const pushToken =
    opts.pushToken ?? baseConfig.hooks?.gmail?.pushToken ?? randomBytes(24).toString("hex");

  const topicInput = opts.topic ?? baseConfig.hooks?.gmail?.topic ?? DEFAULT_GMAIL_TOPIC;
  const parsedTopic = parseTopicPath(topicInput);
  const topicName = parsedTopic?.topicName ?? topicInput;

  const projectId =
    opts.project ?? parsedTopic?.projectId ?? (await resolveProjectIdFromGogCredentials());
  // Gmail watch requires the Pub/Sub topic to live in the OAuth client project.
  if (!projectId) {
    throw new Error(
      "GCP project id required (use --project or check that gog credentials are available)",
    );
  }

  const topicPath = buildTopicPath(projectId, topicName);

  const subscription = opts.subscription ?? DEFAULT_GMAIL_SUBSCRIPTION;
  const label = opts.label ?? DEFAULT_GMAIL_LABEL;
  const hookUrl =
    opts.hookUrl ??
    baseConfig.hooks?.gmail?.hookUrl ??
    buildDefaultHookUrl(hooksPath, resolveGatewayPort(baseConfig));

  const serveBind = opts.bind ?? DEFAULT_GMAIL_SERVE_BIND;
  const servePort = opts.port ?? DEFAULT_GMAIL_SERVE_PORT;
  const normalizedServePath = normalizeServePath(
    normalizeOptionalString(opts.path ?? baseConfig.hooks?.gmail?.serve?.path),
  );
  const normalizedTailscaleTarget = normalizeOptionalString(
    opts.tailscaleTarget ?? baseConfig.hooks?.gmail?.tailscale?.target,
  );

  const includeBody = opts.includeBody ?? true;
  const maxBytes = opts.maxBytes ?? DEFAULT_GMAIL_MAX_BYTES;
  const renewEveryMinutes = opts.renewEveryMinutes ?? DEFAULT_GMAIL_RENEW_MINUTES;

  const tailscaleMode = opts.tailscale ?? "funnel";
  // Tailscale strips the path before proxying; keep a public path while gog
  // listens on "/" whenever Tailscale is enabled.
  const servePath = normalizeServePath(
    tailscaleMode !== "off" && !normalizedTailscaleTarget ? "/" : normalizedServePath,
  );
  const tailscalePath = normalizeServePath(
    opts.tailscalePath ??
      baseConfig.hooks?.gmail?.tailscale?.path ??
      (tailscaleMode !== "off" ? normalizedServePath : servePath),
  );

  await runGcloud(["config", "set", "project", projectId, "--quiet"]);
  await runGcloud([
    "services",
    "enable",
    "gmail.googleapis.com",
    "pubsub.googleapis.com",
    "--project",
    projectId,
    "--quiet",
  ]);

  await ensureTopic(projectId, topicName);
  await runGcloud([
    "pubsub",
    "topics",
    "add-iam-policy-binding",
    topicName,
    "--project",
    projectId,
    "--member",
    DEFAULT_GMAIL_TOPIC_IAM_MEMBER,
    "--role",
    "roles/pubsub.publisher",
    "--quiet",
  ]);

  const pushEndpoint = opts.pushEndpoint
    ? opts.pushEndpoint
    : await ensureTailscaleEndpoint({
        mode: tailscaleMode,
        path: tailscalePath,
        port: servePort,
        target: normalizedTailscaleTarget,
        token: pushToken,
      });

  if (!pushEndpoint) {
    throw new Error("push endpoint required (set --push-endpoint)");
  }

  await ensureSubscription(projectId, subscription, topicName, pushEndpoint);

  const watch = await runCommandWithTimeout(
    [gog.executable, ...buildGogWatchStartArgs({ account: opts.account, label, topic: topicPath })],
    { timeoutMs: 120_000 },
  );
  if (watch.code !== 0) {
    throw new Error(formatCommandResult("gog gmail watch start", watch));
  }

  const nextConfig: OpenClawConfig = {
    ...baseConfig,
    hooks: {
      ...baseConfig.hooks,
      enabled: true,
      path: hooksPath,
      token: hookToken,
      presets: mergeHookPresets(baseConfig.hooks?.presets, "gmail"),
      gmail: {
        ...baseConfig.hooks?.gmail,
        account: opts.account,
        label,
        topic: topicPath,
        subscription,
        pushToken,
        hookUrl,
        includeBody,
        maxBytes,
        renewEveryMinutes,
        serve: {
          ...baseConfig.hooks?.gmail?.serve,
          bind: serveBind,
          port: servePort,
          path: servePath,
        },
        tailscale: {
          ...baseConfig.hooks?.gmail?.tailscale,
          mode: tailscaleMode,
          path: tailscalePath,
          target: normalizedTailscaleTarget,
        },
      },
    },
  };

  const validated = validateConfigObjectWithPlugins(nextConfig);
  if (!validated.ok) {
    throw new Error(`Config validation failed: ${validated.issues[0]?.message ?? "invalid"}`);
  }
  await replaceConfigFile({
    nextConfig: validated.config,
    afterWrite: { mode: "auto" },
  });

  const summary = {
    projectId,
    topic: topicPath,
    subscription,
    pushEndpoint: redactSensitiveUrl(pushEndpoint),
    hookUrl,
    hookToken: maskToken(hookToken),
    pushToken: maskToken(pushToken),
    serve: {
      bind: serveBind,
      port: servePort,
      path: servePath,
    },
  };

  if (opts.json) {
    defaultRuntime.writeJson(summary);
    return;
  }

  defaultRuntime.log("Gmail hooks configured:");
  defaultRuntime.log(`- project: ${projectId}`);
  defaultRuntime.log(`- topic: ${topicPath}`);
  defaultRuntime.log(`- subscription: ${subscription}`);
  defaultRuntime.log(`- push endpoint: ${summary.pushEndpoint}`);
  defaultRuntime.log(`- hook url: ${hookUrl}`);
  defaultRuntime.log(`- config: ${displayPath(CONFIG_PATH)}`);
  defaultRuntime.log(`Next: ${formatCliCommand("openclaw webhooks gmail run")}`);
}

export async function runGmailService(opts: GmailRunOptions) {
  await ensureDependency("gog", ["gogcli"]);
  const config = await captureRuntimeConfigAsyncReader()();

  const overrides: GmailHookOverrides = {
    account: opts.account,
    topic: opts.topic,
    subscription: opts.subscription,
    label: opts.label,
    hookToken: opts.hookToken,
    pushToken: opts.pushToken,
    hookUrl: opts.hookUrl,
    serveBind: opts.bind,
    servePort: opts.port,
    servePath: opts.path,
    includeBody: opts.includeBody,
    maxBytes: opts.maxBytes,
    renewEveryMinutes: opts.renewEveryMinutes,
    tailscaleMode: opts.tailscale,
    tailscalePath: opts.tailscalePath,
    tailscaleTarget: opts.tailscaleTarget,
  };

  const resolved = resolveGmailHookRuntimeConfig(config, overrides);
  if (!resolved.ok) {
    throw new Error(resolved.error);
  }

  const runtimeConfig = resolved.value;
  const scheduler = new GatewayScheduler();
  const controller = new AbortController();
  let shutdownTask: Promise<void> | undefined;
  const detachSignals = () => {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
  };

  const shutdown = () => {
    if (controller.signal.aborted) {
      return;
    }
    controller.abort();
    scheduler.beginClose();
    shutdownTask = (async () => {
      try {
        await stopGmailWatcher();
      } finally {
        await scheduler.stop();
      }
    })()
      .catch((err: unknown) => {
        defaultRuntime.error(`gmail watcher shutdown failed: ${String(err)}`);
      })
      .finally(detachSignals);
  };

  // Own signals before async startup so cancellation cannot leave a late serve child behind.
  // Keep the handlers through shutdown so repeated signals share the same cleanup.
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  try {
    if (runtimeConfig.tailscale.mode !== "off") {
      await ensureDependency("tailscale", ["tailscale"]);
    }
    const result = await startGmailWatcherService(runtimeConfig, {
      scheduler,
      signal: controller.signal,
      prepareGog: offerGogUpgrade,
    });
    if (!result.started && !controller.signal.aborted) {
      throw new Error(result.reason ?? "gmail watcher failed to start");
    }
  } catch (err) {
    shutdown();
    throw err;
  } finally {
    if (controller.signal.aborted) {
      await shutdownTask;
    }
  }
}

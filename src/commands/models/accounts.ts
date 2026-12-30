import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { startGatewayClientWhenEventLoopReady } from "../../../packages/gateway-client/src/readiness.js";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../../packages/gateway-protocol/src/client-info.js";
import type {
  UsersAuthConnectCatalogResult,
  UsersAuthConnectStartParams,
  UsersAuthConnectStartResult,
  UsersAuthConnectStatusResult,
  UsersListModelAccountsResult,
  UsersSelectModelAccountResult,
  UsersSelfResult,
  UsersUnlinkAuthProfileResult,
} from "../../../packages/gateway-protocol/src/schema/users.js";
import type { WizardStep } from "../../../packages/gateway-protocol/src/schema/wizard.js";
import {
  MIN_CLIENT_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
} from "../../../packages/gateway-protocol/src/version.js";
import { sanitizeTerminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { formatRecoveryCommand } from "../../cli/command-format.js";
import { resolveGatewayLocalPortOverride } from "../../cli/gateway-port-option.js";
import { resolveGatewayAuthOptions } from "../../cli/gateway-secret-options.js";
import { parseTimeoutMsWithFallback } from "../../cli/parse-timeout.js";
import { isTerminalInteractive } from "../../cli/terminal-interactivity.js";
import { readGatewayDispatchConfigWithShellEnvFallback } from "../../config/gateway-dispatch-config.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { resolveGatewayClientBootstrap } from "../../gateway/client-bootstrap.js";
import { GatewayClient, GatewayClientRequestError } from "../../gateway/client.js";
import { projectGatewayUrlForDiagnostics } from "../../gateway/connection-details.js";
import {
  gatewayEdgeAuthValueForTarget,
  normalizeEdgeAuthHeadersConfig,
  resolveEdgeAuthHeaders,
} from "../../gateway/edge-auth.js";
import {
  createGatewayUnreachableTransportError,
  isGatewayUnreachableSocketError,
} from "../../gateway/transport-error.js";
import { openUrl } from "../../infra/browser-open.js";
import { ExitError, type RuntimeEnv, writeRuntimeJson } from "../../runtime.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { sleep } from "../../utils/sleep.js";
import { createClackPrompter } from "../../wizard/clack-prompter.js";
import { WizardCancelledError, type WizardPrompter } from "../../wizard/prompts.js";
import { answerGatewayWizardStep } from "../gateway-wizard-step.js";

export type ModelsAccountsOptions = ModelsAccountsGatewayOptions & { json?: boolean };

const SESSION_DEFAULT_NOTE =
  "This default applies to new sessions. Existing sessions keep their selected account.";

async function selectAccountChoice<T extends { id: string; label: string; hint?: string }>(
  message: string,
  choices: T[],
  requested: string | undefined,
  prompter: WizardPrompter,
): Promise<T> {
  if (choices.length === 0) {
    throw new Error(
      `No ${message.toLowerCase()} is available for personal accounts on this Gateway.`,
    );
  }
  const id =
    requested?.trim() ??
    (choices.length === 1
      ? choices[0]?.id
      : await prompter.select({
          message,
          options: choices.map((choice) => ({
            value: choice.id,
            label: sanitizeTerminalText(choice.label),
            hint: choice.hint && sanitizeTerminalText(choice.hint),
          })),
          searchable: true,
        }));
  const selected = choices.find((choice) => choice.id === id);
  if (!selected) {
    throw new Error(
      `Unknown ${message.toLowerCase()} ${sanitizeTerminalText(id ?? "")}. Available: ${choices.map((choice) => sanitizeTerminalText(choice.id)).join(", ")}.`,
    );
  }
  return selected;
}

async function answerAccountStep(step: WizardStep, signal: AbortSignal): Promise<unknown> {
  const prompter = createClackPrompter(process.stderr, signal);
  signal.throwIfAborted();
  const message = sanitizeTerminalText(step.message ?? step.title ?? "Continue");
  const options =
    step.options?.map((option) => ({
      ...option,
      label: sanitizeTerminalText(option.label),
      hint: option.hint && sanitizeTerminalText(option.hint),
    })) ?? [];
  if (step.type === "note" && step.format === "plain") {
    await prompter.plain?.(message);
    return undefined;
  }
  return await answerGatewayWizardStep(
    {
      ...step,
      message,
      title: step.title && sanitizeTerminalText(step.title),
      placeholder: step.placeholder && sanitizeTerminalText(step.placeholder),
      initialValue:
        step.type === "text" && typeof step.initialValue === "string"
          ? sanitizeTerminalText(step.initialValue)
          : step.initialValue,
      options,
    },
    prompter,
    { searchable: true },
  );
}

async function connectAccount(
  client: GatewayClient,
  start: UsersAuthConnectStartParams,
  signal: AbortSignal,
  runtime: RuntimeEnv,
): Promise<UsersAuthConnectStatusResult> {
  signal.throwIfAborted();
  const started = await client.request<UsersAuthConnectStartResult>(
    "users.authConnect.start",
    start,
  );
  const params = { profileId: start.profileId, connectId: started.connectId };
  const readStatus = () =>
    client.request<UsersAuthConnectStatusResult>("users.authConnect.status", params, { signal });
  let active:
    | {
        id: string;
        controller: AbortController;
        answer: Promise<{ value: unknown } | { error: unknown }>;
      }
    | undefined;
  let displayedProgress: string | undefined;
  let openedExternalUrl: string | undefined;
  const retirePrompt = async () => {
    active?.controller.abort();
    await active?.answer;
    active = undefined;
  };
  try {
    signal.throwIfAborted();
    let result = await readStatus();
    while (result.status === "pending") {
      const step = result.step;
      if (active?.id !== step?.id) {
        await retirePrompt();
      }
      signal.throwIfAborted();
      if (step?.externalUrl && step.externalUrl !== openedExternalUrl) {
        runtime.error(`Open this URL to continue:\n${sanitizeTerminalText(step.externalUrl)}`);
        await openUrl(step.externalUrl);
        signal.throwIfAborted();
        openedExternalUrl = step.externalUrl;
      }
      if (step?.type === "progress" || (step?.type === "action" && step.executor !== "client")) {
        if (displayedProgress !== step.id) {
          runtime.error(sanitizeTerminalText(step.message ?? step.title ?? "Working…"));
          displayedProgress = step.id;
        }
      } else if (step && !active) {
        const controller = new AbortController();
        active = {
          id: step.id,
          controller,
          answer: answerAccountStep(step, AbortSignal.any([signal, controller.signal])).then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          ),
        };
      }
      const tick = new AbortController();
      let answer: { value: unknown } | { error: unknown } | undefined;
      try {
        answer = await Promise.race([
          sleep(1_000, AbortSignal.any([signal, tick.signal])).then(() => undefined),
          ...(active ? [active.answer] : []),
        ]);
      } finally {
        tick.abort();
      }
      signal.throwIfAborted();
      if (answer && active) {
        const stepId = active.id;
        await retirePrompt();
        if ("error" in answer) {
          throw answer.error;
        }
        result = await client.request<UsersAuthConnectStatusResult>(
          "users.authConnect.answer",
          { ...params, stepId, value: answer.value },
          { signal },
        );
        if (result.status === "pending" && result.error) {
          runtime.error(sanitizeTerminalText(result.error));
        }
      } else {
        result = await readStatus();
      }
    }
    return result;
  } catch (error) {
    await retirePrompt();
    let cancelled: UsersAuthConnectStatusResult;
    try {
      cancelled = await client.request<UsersAuthConnectStatusResult>(
        "users.authConnect.cancel",
        params,
        { timeoutMs: resolveTimeoutMs("commands.accounts", 3_000) },
      );
      if (cancelled.status === "pending") {
        throw new Error("The sign-in operation is still pending.", { cause: error });
      }
    } catch (cancelError) {
      throw new Error(
        "Could not confirm sign-in cancellation. The connection is closing; run `openclaw models accounts list` to check whether an account was saved.",
        { cause: cancelError },
      );
    }
    if (
      cancelled.status === "connected" ||
      error instanceof WizardCancelledError ||
      signal.aborted
    ) {
      return cancelled;
    }
    throw new Error("Sign-in did not complete. Re-run `openclaw models accounts login`.", {
      cause: error,
    });
  } finally {
    await retirePrompt();
  }
}

export async function modelsAccountsListCommand(
  options: ModelsAccountsOptions & { cursor?: string },
  runtime: RuntimeEnv,
): Promise<void> {
  await withModelsAccountsGateway(options, "read", runtime, async (gateway) => {
    const { client, signal, localPortOverride: port } = gateway;
    const result = await client.request<UsersListModelAccountsResult>(
      "users.listModelAccounts",
      options.cursor ? { cursor: options.cursor } : {},
      { signal },
    );
    if (options.json) {
      writeRuntimeJson(runtime, result);
      return;
    }
    const reuseOptions = options.url || options.tokenFile || options.passwordFile;
    const target = port === undefined ? "" : ` --port ${port}`;
    runtime.log("Personal model accounts:");
    if (result.accounts.length === 0) {
      runtime.log(
        reuseOptions
          ? "No saved accounts on this page. Use `models accounts login` with the same Gateway options."
          : `No saved accounts on this page. Use \`${formatRecoveryCommand(`openclaw models accounts login${target}`)}\`.`,
      );
    }
    for (const account of result.accounts) {
      runtime.log(
        `${account.selected ? "*" : "-"} ${sanitizeTerminalText(account.authProfileId)}  ${sanitizeTerminalText(account.provider)}/${account.authType}  ${sanitizeTerminalText(account.label)}${account.selected ? " (new-session default)" : ""}`,
      );
    }
    runtime.log(SESSION_DEFAULT_NOTE);
    if (result.nextCursor) {
      const cursor = sanitizeTerminalText(result.nextCursor);
      runtime.log(
        reuseOptions
          ? `Next page: repeat the same command with --cursor ${cursor} instead of any previous cursor.`
          : `Next page: ${formatRecoveryCommand(`openclaw models accounts list${target}`)} --cursor ${cursor}`,
      );
    }
  });
}

export async function modelsAccountsLoginCommand(
  options: ModelsAccountsOptions & { provider?: string; method?: string },
  runtime: RuntimeEnv,
): Promise<void> {
  if (!isTerminalInteractive(process.stderr)) {
    throw new Error(
      "Personal account login requires an interactive terminal for protected input. Run this command in a terminal, or use Connected accounts in Profile. Never paste credentials or authorization codes into chat or command arguments.",
    );
  }
  try {
    await withModelsAccountsGateway(
      options,
      "write",
      runtime,
      async ({ client, signal, profile }) => {
        const profileId = profile.id;
        const catalog = await client.request<UsersAuthConnectCatalogResult>(
          "users.authConnect.catalog",
          { profileId },
          { signal },
        );
        signal.throwIfAborted();
        const prompter = createClackPrompter(process.stderr, signal);
        const provider = await selectAccountChoice(
          "Provider",
          catalog.providers,
          options.provider,
          prompter,
        );
        const method =
          options.method?.trim() === "device-code" &&
          !provider.methods.some((entry) => entry.id === "device-code")
            ? { id: "device-code" }
            : await selectAccountChoice(
                "Sign-in method",
                provider.methods,
                options.method,
                prompter,
              );
        signal.throwIfAborted();
        const result = await connectAccount(
          client,
          { profileId, provider: provider.id, method: method.id },
          signal,
          runtime,
        );
        if (options.json) {
          writeRuntimeJson(runtime, { profileId, provider: provider.id, ...result });
        }
        if (result.status === "connected") {
          if (!options.json) {
            runtime.log(
              `Signed in: ${sanitizeTerminalText(result.authProfileId)}. ${SESSION_DEFAULT_NOTE}`,
            );
          }
          return;
        }
        if (result.status === "cancelled") {
          runtime.error("Personal account sign-in cancelled.");
          throw new ExitError(130);
        }
        if (options.json) {
          throw new ExitError(1);
        }
        const reason = result.status === "failed" ? ` (${result.reason})` : "";
        throw new Error(
          `Personal account sign-in ${result.status}${reason}. Re-run the login command.`,
        );
      },
    );
  } catch (error) {
    if (error instanceof WizardCancelledError) {
      throw new ExitError(130, "Personal account sign-in cancelled.");
    }
    throw error;
  }
}

export async function modelsAccountsUpdateDefaultCommand(
  options: ModelsAccountsOptions &
    ({ action: "use"; authProfileId: string } | { action: "clear-default"; provider: string }),
  runtime: RuntimeEnv,
): Promise<void> {
  await withModelsAccountsGateway(
    options,
    "write",
    runtime,
    async ({ client, signal, profile }) => {
      const profileId = profile.id;
      const result = await client.request<
        UsersSelectModelAccountResult | UsersUnlinkAuthProfileResult
      >(
        options.action === "use" ? "users.selectModelAccount" : "users.unlinkAuthProfile",
        {
          profileId,
          ...(options.action === "use"
            ? { authProfileId: options.authProfileId }
            : { provider: options.provider }),
        },
        { signal },
      );
      if (options.json) {
        writeRuntimeJson(runtime, { profileId, ...result });
      } else {
        runtime.log(
          options.action === "use"
            ? `Selected ${sanitizeTerminalText(options.authProfileId)}. ${SESSION_DEFAULT_NOTE}`
            : `Cleared the ${sanitizeTerminalText(options.provider)} new-session default. Saved credentials and existing session accounts are unchanged.`,
        );
      }
    },
  );
}

type ModelsAccountsGatewayOptions = {
  url?: string;
  port?: string;
  tokenFile?: string;
  passwordFile?: string;
  timeout?: string;
};

type ModelsAccountsGatewayContext = {
  localPortOverride?: number;
  client: GatewayClient;
  signal: AbortSignal;
  profile: UsersSelfResult["profile"];
};

async function withModelsAccountsGateway<T>(
  options: ModelsAccountsGatewayOptions,
  access: "read" | "write",
  runtime: RuntimeEnv,
  run: (context: ModelsAccountsGatewayContext) => Promise<T>,
): Promise<T> {
  const localPortOverride = resolveGatewayLocalPortOverride(options);
  const explicitTimeoutMs =
    options.timeout === undefined
      ? undefined
      : parseTimeoutMsWithFallback(options.timeout, 30_000, { invalidType: "error" });
  const config = await readGatewayDispatchConfigWithShellEnvFallback();
  const timeoutMs = resolveTimerTimeoutMs(
    explicitTimeoutMs,
    resolveTimeoutMs("cli.models.accounts", 30_000, config),
  );
  const { gatewayToken: token, gatewayPassword: password } = resolveGatewayAuthOptions(options);
  const bootstrap = await resolveGatewayClientBootstrap({
    config,
    gatewayUrl: options.url,
    localPortOverride,
    explicitAuth: { token, password },
  });
  const gatewayUrl = projectGatewayUrlForDiagnostics(bootstrap.url);
  runtime.error(`Scope: Personal\nGateway: ${sanitizeTerminalText(gatewayUrl)}`);
  const edgeAuthHeaders = await resolveEdgeAuthHeaders({
    config,
    value: normalizeEdgeAuthHeadersConfig(
      gatewayEdgeAuthValueForTarget({ config, targetUrl: bootstrap.url }),
    ),
    targetUrl: bootstrap.url,
    env: process.env,
  });
  const lifetime = new AbortController();
  const ready = createDeferredCore();
  const fail = (error: Error) => {
    lifetime.abort(error);
    ready.reject(error);
    client.stop();
  };
  const client = new GatewayClient({
    url: bootstrap.url,
    deviceAuthScope: bootstrap.deviceAuthScope,
    ...(bootstrap.sshTunnel ? { sshTunnel: bootstrap.sshTunnel } : {}),
    token: bootstrap.auth.token,
    password: bootstrap.auth.password,
    edgeAuthHeaders,
    tlsFingerprint: bootstrap.tlsFingerprint,
    preauthHandshakeTimeoutMs: bootstrap.preauthHandshakeTimeoutMs,
    requestTimeoutMs: timeoutMs,
    clientName: GATEWAY_CLIENT_NAMES.CLI,
    clientDisplayName: "openclaw models accounts",
    mode: GATEWAY_CLIENT_MODES.CLI,
    role: "operator",
    scopes: access === "write" ? ["operator.read", "operator.write"] : ["operator.read"],
    minProtocol: MIN_CLIENT_PROTOCOL_VERSION,
    maxProtocol: PROTOCOL_VERSION,
    notifyOnStartupRetry: true,
    onHelloOk: () => ready.resolve(),
    onConnectError: (error) =>
      fail(
        isGatewayUnreachableSocketError(error)
          ? createGatewayUnreachableTransportError({
              cause: error,
              connectionDetails: bootstrap.connectionDetails,
            })
          : error,
      ),
    onClose: () => {
      fail(new Error("Gateway connection closed. Re-run the personal-account command."));
    },
  });
  const cancel = () => {
    const error = new ExitError(130, "Personal account operation cancelled.");
    lifetime.abort(error);
    ready.reject(error);
  };
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  const timer = setTimeout(() => fail(new Error("Gateway connection timed out.")), timeoutMs);
  try {
    await Promise.all([
      ready.promise,
      startGatewayClientWhenEventLoopReady(client, {
        timeoutMs,
        signal: lifetime.signal,
        clientOptions: { preauthHandshakeTimeoutMs: bootstrap.preauthHandshakeTimeoutMs },
      }).then((result) => {
        if (!result.ready) {
          throw lifetime.signal.reason ?? new Error("Gateway connection timed out.");
        }
        return result;
      }),
    ]);
    clearTimeout(timer);
    lifetime.signal.throwIfAborted();
    let profile: UsersSelfResult["profile"];
    try {
      ({ profile } = await client.request<UsersSelfResult>(
        "users.self",
        {},
        {
          signal: lifetime.signal,
        },
      ));
    } catch (error) {
      lifetime.signal.throwIfAborted();
      if (error instanceof GatewayClientRequestError && error.gatewayCode === "FORBIDDEN") {
        throw new Error(
          [
            "Personal model accounts require a signed-in person with access to this Gateway.",
            "Use --url with its Tailscale Serve or trusted-proxy WSS address. Omit shared Gateway token/password credentials when using Tailscale identity.",
            "For proxy client sign-in, see https://docs.openclaw.ai/gateway/remote#gateway-behind-an-identity-aware-proxy. Browser sign-in and device pairing alone do not identify this CLI; ask an administrator if access is denied.",
            "For shared or agent-local credentials instead, use `openclaw models auth login`.",
          ].join("\n"),
          { cause: error },
        );
      }
      throw error;
    }
    lifetime.signal.throwIfAborted();
    const person =
      profile.displayName?.trim() ||
      profile.emails[0] ||
      profile.githubIdentity?.login ||
      profile.id;
    runtime.error(`Person: ${sanitizeTerminalText(person)}`);
    return await run({ client, signal: lifetime.signal, profile, localPortOverride });
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    lifetime.abort();
    try {
      await client.stopAndWait({ timeoutMs: resolveTimeoutMs("cli.models.accounts-close", 1_000) });
    } catch {
      client.stop();
    }
  }
}

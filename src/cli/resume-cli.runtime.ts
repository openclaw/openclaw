import { cancel } from "@clack/prompts";
import { validateSessionsResolveResult as validateHandoffSessionResolveResult } from "../../packages/gateway-protocol/src/session-result-validators.js";
import { selectStyled } from "../../packages/terminal-core/src/prompt-select-styled.js";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { defaultRuntime } from "../runtime.js";
import { decodeResumeHandoff } from "../shared/resume-handoff.js";
import type { GatewayChatClient } from "../tui/gateway-chat.js";
import {
  buildSessionChoices,
  loadRecentSessions,
  resolveResumeSession,
  type SessionPickerChoice,
} from "../tui/tui-session-picker.js";
import { formatRecoveryCommand } from "./command-format.js";
import type { ResumeCliOptions } from "./resume-cli.js";
import { registerSignalExitGate } from "./signal-exit-barrier.js";
import { isTerminalInteractive } from "./terminal-interactivity.js";

function inspectSessionsHint() {
  return `\`${formatRecoveryCommand("openclaw sessions --all-agents --limit all")}\` to inspect stored sessions across local agents`;
}
const RESUME_HANDOFF_UNRESOLVED =
  "Could not resolve the session handoff. Copy a fresh command from the Control UI.";

async function formatResumeConnectionError(error: unknown): Promise<Error> {
  const [{ formatTuiErrorMessage }, { resolveGatewayDisconnectState }] = await Promise.all([
    import("../tui/tui-formatters.js"),
    import("../tui/tui.js"),
  ]);
  const details =
    error && typeof error === "object" && "details" in error ? error.details : undefined;
  const state = resolveGatewayDisconnectState({
    reason: formatTuiErrorMessage(error),
    details,
  });
  return new Error(
    [
      state.connectionStatus,
      state.remediation ??
        "Check that the Gateway is running and your --url/--token/--password are correct.",
    ].join("\n"),
    { cause: error },
  );
}

async function connectResumeGateway(opts: ResumeCliOptions, handoffTarget: boolean) {
  const { GatewayChatClient } = await import("../tui/gateway-chat.js");
  const client = await GatewayChatClient.connect({
    ...opts,
    ...(handoffTarget
      ? { allowConfiguredAuthForExactTarget: true, suppressEnvAuthFallback: true }
      : {}),
  });
  let interrupted = false;
  let signalInterrupted = () => {};
  const interruptedWait = new Promise<void>((resolve) => {
    signalInterrupted = resolve;
  });
  const clientOwner = trackResumeClientGate(client, () => {
    interrupted = true;
    signalInterrupted();
  });
  try {
    const handshake = new Promise<void>((resolve, reject) => {
      client.onConnected = resolve;
      client.onConnectError = reject;
      client.onDisconnected = (reason) => reject(new Error(reason || "Gateway connection closed"));
      client.start();
    });
    await Promise.race([handshake, interruptedWait]);
    if (interrupted) {
      throw new Error("Gateway connection interrupted.");
    }
    return { client, clientOwner };
  } catch (error) {
    try {
      await clientOwner.stop();
    } finally {
      clientOwner.release();
    }
    throw await formatResumeConnectionError(error);
  }
}

function trackResumeClientGate(client: GatewayChatClient, onInterrupt: () => void) {
  let releaseGate = () => {};
  const gateFinished = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let stopping: Promise<void> | undefined;
  const stop = () => (stopping ??= Promise.resolve().then(() => client.stop()));
  const unregisterGate = registerSignalExitGate(gateFinished, () => {
    onInterrupt();
    void stop().catch(() => undefined);
  });
  return {
    stop,
    release() {
      releaseGate();
      unregisterGate();
    },
  };
}

function formatResumeCandidate(candidate: SessionPickerChoice): string {
  const label = sanitizeTerminalText(candidate.label);
  const key = sanitizeTerminalText(candidate.value);
  return label === key ? key : `${label} [${key}]`;
}

export async function runResumeCommand(query: string | undefined, opts: ResumeCliOptions) {
  const { handoff: encodedHandoff, ...connectionOptions } = opts;
  if (encodedHandoff !== undefined && (query !== undefined || opts.url !== undefined)) {
    throw new Error("--handoff cannot be combined with a positional query or --url.");
  }
  const handoff = encodedHandoff === undefined ? undefined : decodeResumeHandoff(encodedHandoff);
  if (!isTerminalInteractive()) {
    throw new Error(
      "Attaching to a session requires an interactive terminal. Re-run the same command from an interactive terminal.",
    );
  }
  const resolvedQuery = query?.trim();
  const parsedQuery = parseAgentSessionKey(resolvedQuery);
  const reuseGatewayOptions = Object.values(connectionOptions).some(Boolean);
  const explicitGlobalSession = parsedQuery?.rest === "global" ? parsedQuery : undefined;
  let connection: GatewayChatClient["connection"];
  let sessionKey: string | null;
  if (handoff) {
    const parsed = parseAgentSessionKey(handoff.sessionKey)!;
    const { client, clientOwner } = await connectResumeGateway(
      { ...connectionOptions, url: handoff.gatewayUrl },
      true,
    );
    try {
      let result: unknown;
      try {
        result = await client.resolveSession({
          key: handoff.sessionKey,
          agentId: parsed.agentId,
          includeGlobal: true,
          allowMissing: true,
        });
      } catch {
        throw new Error(RESUME_HANDOFF_UNRESOLVED);
      }
      if (!validateHandoffSessionResolveResult(result) || !result.ok) {
        throw new Error(RESUME_HANDOFF_UNRESOLVED);
      }
      const canonicalKeyOwner = parseAgentSessionKey(result.key)?.agentId;
      if (result.agentId !== parsed.agentId || canonicalKeyOwner !== result.agentId) {
        throw new Error(RESUME_HANDOFF_UNRESOLVED);
      }
      connection = client.connection;
      sessionKey = result.key;
    } finally {
      try {
        await clientOwner.stop();
      } finally {
        clientOwner.release();
      }
    }
  } else {
    const { client, clientOwner } = await connectResumeGateway(connectionOptions, false);
    let sessions: Awaited<ReturnType<typeof loadRecentSessions>> = [];
    let storedKey: string | undefined;
    try {
      connection = client.connection;
      if (resolvedQuery && parsedQuery && !explicitGlobalSession) {
        const result = await client.resolveSession({
          key: resolvedQuery,
          agentId: parsedQuery.agentId,
          includeGlobal: false,
          allowMissing: true,
        });
        if (result.ok) {
          storedKey = result.key;
        }
      }
      if (!storedKey) {
        sessions = await loadRecentSessions(
          client,
          explicitGlobalSession
            ? { agentId: explicitGlobalSession.agentId, includeGlobal: true }
            : undefined,
        );
      }
    } catch (error) {
      throw await formatResumeConnectionError(error);
    } finally {
      try {
        await clientOwner.stop();
      } finally {
        clientOwner.release();
      }
    }
    if (storedKey) {
      sessionKey = storedKey;
    } else if (explicitGlobalSession) {
      sessionKey = `agent:${explicitGlobalSession.agentId}:global`;
    } else if (resolvedQuery) {
      const resolution = resolveResumeSession(sessions, resolvedQuery);
      if (resolution.kind !== "match") {
        if (resolution.kind === "ambiguous") {
          defaultRuntime.error(
            `Session query ${JSON.stringify(resolvedQuery)} is ambiguous. Candidates:`,
          );
          for (const candidate of resolution.candidates) {
            defaultRuntime.error(`  ${formatResumeCandidate(candidate)}`);
          }
          defaultRuntime.error("Use a longer name or the exact session key.");
        } else {
          defaultRuntime.error(`No recent session matched ${JSON.stringify(resolvedQuery)}.`);
          defaultRuntime.error(
            reuseGatewayOptions
              ? "Run the same command without the query to choose from recent sessions on this Gateway."
              : `Run \`${formatRecoveryCommand("openclaw resume")}\` to choose from recent sessions or ${inspectSessionsHint()}.`,
          );
        }
        defaultRuntime.exit(1);
        return;
      }
      sessionKey = resolution.session.value;
    } else {
      const choices = buildSessionChoices(sessions);
      if (choices.length === 0) {
        throw new Error(
          reuseGatewayOptions
            ? "No recent sessions found. Start a session using `tui` with the same Gateway options."
            : `No recent sessions found. Run ${inspectSessionsHint()} or \`${formatRecoveryCommand("openclaw tui")}\` to start one.`,
        );
      }
      const selected = await selectStyled({
        message: "Resume a session",
        options: choices.map((choice) => ({
          value: choice.value,
          label: formatResumeCandidate(choice),
          hint: choice.description ? sanitizeTerminalText(choice.description) : undefined,
        })),
      });
      if (typeof selected === "symbol") {
        cancel("Cancelled.");
        return;
      }
      sessionKey = selected;
    }
  }
  if (!sessionKey) {
    return;
  }
  const { runTui } = await import("../tui/tui.js");
  await runTui({
    boundGateway: {
      url: handoff?.gatewayUrl ?? connection.url,
      ...(connection.token ? { token: connection.token } : {}),
      ...(connection.password ? { password: connection.password } : {}),
      ...(connection.tlsFingerprint ? { tlsFingerprint: connection.tlsFingerprint } : {}),
    },
    session: sessionKey,
  });
}

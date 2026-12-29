import { addTimerTimeoutGraceMs } from "@openclaw/normalization-core/number-coercion";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { PluginRuntime, RuntimeLogger } from "../plugins/runtime/types.js";
import { resolveTranscriptsConfig } from "../transcripts/config.js";
import {
  ensureMeetingAudioBackend,
  resolveMeetingAudioRuntimeForFormat,
  type MeetingAudioBackend,
  type MeetingAudioRuntime,
} from "./audio-backend.js";
import { openMeetingWithBrowser, recoverMeetingBrowserTab } from "./browser-controller.js";
import { callMeetingBrowserProxyOnNode, resolveMeetingBrowserNode } from "./browser-node.js";
import { resolveLocalMeetingBrowserRequest } from "./browser-request.js";
import {
  leaveMeetingWithBrowser,
  readMeetingTranscriptWithBrowser,
} from "./browser-session-control.js";
import { parseMeetingChromeNodeResult } from "./chrome-node-result.js";
import type {
  CommandPairAudioBridge,
  ExternalAudioBridge,
  MeetingChromeLaunchParams,
  MeetingChromeRecoveryParams,
  NodeAudioBridge,
  MeetingChromeTransportConfig,
  MeetingChromeTransportOptions,
} from "./chrome-transport-types.js";
import {
  configuredMeetingAudioTimeout,
  meetingNodeSetupRpcTimeoutMs,
} from "./node-audio-config.js";
import type { MeetingBrowserRequestCaller } from "./platform-adapter-contract.js";
import type { MeetingRealtimeAudioTransport } from "./realtime-audio-transport.js";
import { createBrowserMeetingRealtimeAudioTransport } from "./realtime-browser-audio-transport.js";
import type { MeetingRealtimeAudioEngineHandle } from "./realtime-engine.js";
import type {
  MeetingBrowserHealth,
  MeetingBrowserTab,
  MeetingTranscriptSnapshot,
} from "./session-types.js";

export type {
  MeetingChromeTransportConfig,
  MeetingChromeTransportOptions,
} from "./chrome-transport-types.js";

type BrowserRouteParams<Config> = {
  runtime: PluginRuntime;
  config: Config;
  transport?: "chrome" | "chrome-node";
  nodeId?: string;
};

type BrowserSessionTab<Config> = BrowserRouteParams<Config> & {
  meetingSessionId: string;
  meetingUrl: string;
  tab: MeetingBrowserTab;
};

function createMeetingChromeTransportWithAudioPolicy<
  Config extends MeetingChromeTransportConfig,
  Mode extends string,
  Health extends MeetingBrowserHealth,
  Transcript extends MeetingTranscriptSnapshot,
  LocalBridge extends CommandPairAudioBridge,
  ExternalBridge extends ExternalAudioBridge,
>(
  options: MeetingChromeTransportOptions<Mode, Health, Transcript>,
  audioBridge: {
    local(engine: MeetingRealtimeAudioEngineHandle, audio: MeetingAudioRuntime): LocalBridge;
    external?: () => ExternalBridge;
  },
) {
  async function openOrRecoverMeeting(params: {
    callBrowser: MeetingBrowserRequestCaller;
    config: Config;
    fullConfig: OpenClawConfig;
    meetingSessionId: string;
    mode: Mode;
    trackedTargetId?: string;
    url: string;
    locationLabel: string;
  }) {
    const captureCaptions =
      params.mode === "transcribe" ||
      resolveTranscriptsConfig(params.fullConfig.transcripts).enabled;
    if (params.config.chrome.launch) {
      return await openMeetingWithBrowser({
        adapter: options.platform,
        callBrowser: params.callBrowser,
        config: params.config.chrome,
        session: {
          captureCaptions,
          meetingSessionId: params.meetingSessionId,
          mode: params.mode,
          url: params.url,
        },
      });
    }
    const recovered = await recoverMeetingBrowserTab({
      adapter: options.platform,
      allowSessionAdoption: true,
      autoJoin: params.config.chrome.autoJoin,
      callBrowser: params.callBrowser,
      captureCaptions,
      config: params.config.chrome,
      locationLabel: params.locationLabel,
      meetingSessionId: params.meetingSessionId,
      mode: params.mode,
      requestedMeetingUrl: params.url,
      trackedMeetingUrl: params.url,
      trackedTargetId: params.trackedTargetId,
    });
    return {
      launched: false,
      browser: recovered.browser,
      tab: recovered.targetId ? { targetId: recovered.targetId, openedByPlugin: false } : undefined,
    };
  }

  async function rollbackBrowserJoin(params: {
    callBrowser: MeetingBrowserRequestCaller;
    config: Config;
    logger: RuntimeLogger;
    meetingSessionId: string;
    tab?: MeetingBrowserTab;
    url: string;
  }) {
    if (!params.tab) {
      return;
    }
    if (
      options.startupFailurePolicy === "owned" &&
      (!params.config.chrome.launch || !params.tab.openedByPlugin)
    ) {
      return;
    }
    const result = await leaveMeetingWithBrowser({
      adapter: options.platform,
      callBrowser: params.callBrowser,
      launch: true,
      meetingSessionId: params.meetingSessionId,
      meetingUrl: params.url,
      tab: params.tab,
      timeoutMs: params.config.chrome.joinTimeoutMs,
    }).catch((error: unknown) => ({
      left: false,
      note: error instanceof Error ? error.message : String(error),
    }));
    if (!result.left) {
      params.logger.warn(
        `${options.platform.logScope} browser rollback after realtime startup failure did not complete: ${result.note}`,
      );
    }
  }

  async function prepareAudioRuntime(params: {
    runtime: PluginRuntime;
    config: Config;
    timeoutMs: number;
  }): Promise<MeetingAudioRuntime> {
    const audio = resolveMeetingAudioRuntimeForFormat({
      backend: params.config.chrome.audioBackend,
      bufferBytes: params.config.chrome.audioBufferBytes,
      format: params.config.chrome.audioFormat,
      inputCommand: params.config.chrome.audioInputCommandOverride,
      outputCommand: params.config.chrome.audioOutputCommandOverride,
    });
    await ensureMeetingAudioBackend({
      backend: audio.backend,
      timeoutMs: params.timeoutMs,
      run: async (argv, timeoutMs) => {
        const result = await params.runtime.system.runCommandWithTimeout(argv, { timeoutMs });
        return { ...result, code: result.code ?? 1 };
      },
    });
    return audio;
  }

  async function startRealtimeEngine(
    params: MeetingChromeLaunchParams<Config, Mode>,
    transport: MeetingRealtimeAudioTransport,
    node?: { nodeId: string; bridgeId: string },
  ): Promise<MeetingRealtimeAudioEngineHandle> {
    const bindings = options.runtime.createBindings({ platform: options.platform, ...params });
    const engineContext = {
      config: params.config,
      fullConfig: params.fullConfig,
      runtime: params.runtime,
      meetingSessionId: params.meetingSessionId,
      requesterSessionKey: params.requesterSessionKey,
      ...(node ? { logPrefix: "node" as const } : {}),
      transport,
      logger: params.logger,
    };
    if (params.mode === "agent") {
      return await options.runtime.startAgentRealtimeEngine({
        platform: bindings.platform,
        ...engineContext,
        consultAgent: bindings.consultAgent,
      });
    }
    return await options.runtime.startRealtimeEngine({
      ...engineContext,
      config: {
        ...params.config,
        realtime: { ...params.config.realtime, strategy: "bidi" },
      },
      ...bindings,
      ...(node
        ? {
            talkSessionId: `${options.platform.id}:${params.meetingSessionId}:${node.bridgeId}:node-realtime`,
            talkContext: node,
          }
        : {}),
    });
  }

  async function startLocalAudioBridge(
    params: MeetingChromeLaunchParams<Config, Mode> & {
      audio: MeetingAudioRuntime;
      callBrowser: MeetingBrowserRequestCaller;
      tab?: MeetingBrowserTab;
    },
  ): Promise<LocalBridge | ExternalBridge | undefined> {
    if (!options.isTalkBackMode(params.mode)) {
      return undefined;
    }
    if (audioBridge.external) {
      if (params.config.chrome.audioBridgeCommand) {
        if (params.mode === "agent") {
          throw new Error(
            "Chrome agent mode requires chrome.audioInputCommand and chrome.audioOutputCommand so OpenClaw can run STT and regular TTS directly.",
          );
        }
        const bridge = await params.runtime.system.runCommandWithTimeout(
          params.config.chrome.audioBridgeCommand,
          { timeoutMs: params.config.chrome.joinTimeoutMs },
        );
        if (bridge.code !== 0) {
          throw new Error(
            `failed to start Chrome audio bridge: ${bridge.stderr || bridge.stdout || bridge.code}`,
          );
        }
        return audioBridge.external();
      }
      if (!params.config.chrome.audioInputCommand || !params.config.chrome.audioOutputCommand) {
        throw new Error(
          "Chrome talk-back mode requires chrome.audioInputCommand and chrome.audioOutputCommand, or chrome.audioBridgeCommand for an external bridge.",
        );
      }
    }
    let transport = options.runtime.createLocalAudioTransport({
      inputCommand: params.audio.inputCommand,
      outputCommand: params.audio.outputCommand,
      audioFormat: params.config.chrome.audioFormat,
      bargeInInputCommand: params.config.chrome.bargeInInputCommand,
      bargeInRmsThreshold: params.config.chrome.bargeInRmsThreshold,
      bargeInPeakThreshold: params.config.chrome.bargeInPeakThreshold,
      bargeInCooldownMs: params.config.chrome.bargeInCooldownMs,
      logger: params.logger,
      logScope: options.platform.logScope,
    });
    try {
      transport = await captureBrowserAudio(params, transport, params.callBrowser, params.tab);
      const engine = await startRealtimeEngine(params, transport);
      return audioBridge.local(engine, params.audio);
    } catch (error) {
      await transport.dispose().catch((cleanupError: unknown) => {
        params.logger.warn(
          `${options.platform.logScope} audio transport cleanup after realtime startup failure did not complete: ${formatErrorMessage(cleanupError)}`,
        );
      });
      throw error;
    }
  }

  function captureBrowserAudio(
    params: MeetingChromeLaunchParams<Config, Mode>,
    nativeTransport: MeetingRealtimeAudioTransport,
    callBrowser: MeetingBrowserRequestCaller,
    tab?: MeetingBrowserTab,
  ) {
    return createBrowserMeetingRealtimeAudioTransport({
      ...params,
      nativeTransport,
      callBrowser,
      hasConfiguredInputCommand: params.config.chrome.audioInputCommandOverride !== undefined,
      buildCaptureScript: options.platform.browser.buildAudioCaptureScript?.bind(
        options.platform.browser,
      ),
      meetingUrl: params.url,
      targetId: tab?.targetId,
      audioFormat: params.config.chrome.audioFormat,
    });
  }

  async function launchInChrome(params: MeetingChromeLaunchParams<Config, Mode>): Promise<{
    launched: boolean;
    audioBackend?: MeetingAudioBackend;
    audioBridge?: LocalBridge | ExternalBridge;
    browser?: Health;
    tab?: MeetingBrowserTab;
  }> {
    const audio = options.isTalkBackMode(params.mode)
      ? await prepareAudioRuntime({
          runtime: params.runtime,
          config: params.config,
          timeoutMs: Math.min(
            params.config.chrome.joinTimeoutMs,
            resolveTimeoutMs("meeting-bot.chrome.setup", 10_000),
          ),
        })
      : undefined;
    if (audio && audioBridge.external && params.config.chrome.audioBridgeHealthCommand) {
      const health = await params.runtime.system.runCommandWithTimeout(
        params.config.chrome.audioBridgeHealthCommand,
        { timeoutMs: params.config.chrome.joinTimeoutMs },
      );
      if (health.code !== 0) {
        throw new Error(
          `Chrome audio bridge health check failed: ${health.stderr || health.stdout || health.code}`,
        );
      }
    }
    const callBrowser = await resolveLocalMeetingBrowserRequest(params.runtime);
    const result = await openOrRecoverMeeting({
      ...params,
      callBrowser,
      locationLabel: "in local Chrome",
    });
    if (!options.isRealtimeRouteReady(params.mode, result.browser)) {
      return { ...result, audioBackend: audio?.backend };
    }
    try {
      return {
        ...result,
        audioBackend: audio?.backend,
        audioBridge: audio
          ? await startLocalAudioBridge({ ...params, audio, callBrowser, tab: result.tab })
          : undefined,
      };
    } catch (error) {
      if (!options.preserveTrackedBrowserOnEngineFailure || !params.trackedTargetId) {
        await rollbackBrowserJoin({
          ...params,
          callBrowser,
          tab: result.tab,
        });
      }
      throw error;
    }
  }

  const parseNodeResult = (raw: unknown) =>
    parseMeetingChromeNodeResult<Health>(
      raw,
      `${options.meetingLabel} node returned an invalid start result.`,
    );

  async function resolveNodeRoute(params: BrowserRouteParams<Config>) {
    const nodeId =
      params.nodeId ??
      (await resolveMeetingBrowserNode({
        adapter: options.browserNodeAdapter,
        runtime: params.runtime,
        requestedNode: params.config.chromeNode.node,
      }));
    const callBrowser: MeetingBrowserRequestCaller = (request) =>
      callMeetingBrowserProxyOnNode({
        ...request,
        runtime: params.runtime,
        nodeId,
        adapter: options.browserNodeAdapter,
      });
    return { nodeId, callBrowser };
  }

  async function resolveBrowserRoute(params: BrowserRouteParams<Config>) {
    const transport = params.transport ?? (params.nodeId ? "chrome-node" : "chrome");
    return transport === "chrome-node"
      ? resolveNodeRoute(params)
      : { nodeId: undefined, callBrowser: await resolveLocalMeetingBrowserRequest(params.runtime) };
  }

  async function launchOnNode(params: MeetingChromeLaunchParams<Config, Mode>): Promise<{
    nodeId: string;
    launched: boolean;
    audioBackend?: MeetingAudioBackend;
    audioBridge?: NodeAudioBridge | ExternalBridge;
    browser?: Health;
    tab?: MeetingBrowserTab;
  }> {
    const { nodeId, callBrowser } = await resolveNodeRoute({
      runtime: params.runtime,
      config: params.config,
    });
    const audioParams = {
      ...configuredMeetingAudioTimeout(params.fullConfig),
      audioBackend: params.config.chrome.audioBackend,
      audioFormat: params.config.chrome.audioFormat,
      audioBufferBytes: params.config.chrome.audioBufferBytes,
      ...(params.config.chrome.audioInputCommandOverride
        ? { audioInputCommand: params.config.chrome.audioInputCommandOverride }
        : {}),
      ...(params.config.chrome.audioOutputCommandOverride
        ? { audioOutputCommand: params.config.chrome.audioOutputCommandOverride }
        : {}),
    };
    let nodeInfo: unknown;
    try {
      nodeInfo = await params.runtime.nodes.invoke({
        nodeId,
        command: options.nodeCommandName,
        params: { action: "stopByUrl", url: params.url, mode: params.mode },
        timeoutMs: resolveTimeoutMs("meeting-bot.chrome.node-ready", 5_000),
      });
    } catch (error) {
      params.logger.debug?.(
        `${options.platform.logScope} node bridge cleanup ignored: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const audioSetup = options.isTalkBackMode(params.mode)
      ? parseNodeResult(
          await params.runtime.nodes.invoke({
            nodeId,
            command: options.nodeCommandName,
            params: {
              action: "setup",
              ...audioParams,
            },
            timeoutMs: resolveTimeoutMs(
              "meeting-bot.chrome.node-launch",
              meetingNodeSetupRpcTimeoutMs(params.fullConfig, nodeInfo),
              params.fullConfig,
            ),
          }),
        )
      : undefined;
    const browser = await openOrRecoverMeeting({
      ...params,
      callBrowser,
      locationLabel: "on the selected Chrome node",
    });
    if (!options.isRealtimeRouteReady(params.mode, browser.browser)) {
      return {
        nodeId,
        launched: browser.launched,
        audioBackend: audioSetup?.audioBackend,
        browser: browser.browser,
        tab: browser.tab,
      };
    }
    let startedBridgeId: string | undefined;
    let audioTransport: ReturnType<typeof options.runtime.createNodeAudioTransport> | undefined;
    try {
      const raw = await params.runtime.nodes.invoke({
        nodeId,
        command: options.nodeCommandName,
        params: {
          action: "start",
          url: params.url,
          mode: params.mode,
          launch: false,
          browserProfile: params.config.chrome.browserProfile,
          joinTimeoutMs: params.config.chrome.joinTimeoutMs,
          ...audioParams,
          ...(audioBridge.external
            ? {
                audioBridgeCommand: params.config.chrome.audioBridgeCommand,
                audioBridgeHealthCommand: params.config.chrome.audioBridgeHealthCommand,
              }
            : {}),
        },
        timeoutMs: addTimerTimeoutGraceMs(params.config.chrome.joinTimeoutMs) ?? 1,
      });
      const result = parseNodeResult(raw);
      if (result.audioBridge?.type !== "node-command-pair") {
        return {
          nodeId,
          launched: browser.launched || result.launched === true,
          audioBackend: result.audioBackend ?? audioSetup?.audioBackend,
          browser: browser.browser ?? result.browser,
          tab: browser.tab,
          ...(audioBridge.external && result.audioBridge?.type === "external-command"
            ? { audioBridge: audioBridge.external() }
            : {}),
        };
      }
      if (!result.bridgeId) {
        throw new Error(`${options.meetingLabel} node did not return an audio bridge id.`);
      }
      startedBridgeId = result.bridgeId;
      let transport = options.runtime.createNodeAudioTransport({
        runtime: params.runtime,
        nodeId,
        bridgeId: result.bridgeId,
        audioFormat: params.config.chrome.audioFormat,
        audioPullMaxMs: result.audioBridge.audioPullMaxMs,
        logger: params.logger,
        commandName: options.nodeCommandName,
        logScope: options.platform.logScope,
        logPrefix: params.mode === "agent" ? "node agent" : "node",
      });
      audioTransport = transport;
      Reflect.set(
        transport,
        Symbol.for("openclaw.internal.meeting-node-output-generation.v1"),
        result.audioBridge.outputGeneration === true,
      );
      transport = await captureBrowserAudio(params, transport, callBrowser, browser.tab);
      audioTransport = transport;
      const engine = await startRealtimeEngine(params, transport, {
        nodeId,
        bridgeId: result.bridgeId,
      });
      return {
        nodeId,
        launched: browser.launched || result.launched === true,
        audioBackend: result.audioBackend ?? audioSetup?.audioBackend,
        audioBridge: {
          type: "node-command-pair",
          nodeId,
          bridgeId: result.bridgeId,
          ...engine,
        },
        browser: browser.browser ?? result.browser,
        tab: browser.tab,
      };
    } catch (error) {
      await audioTransport?.dispose().catch((cleanupError: unknown) => {
        params.logger.warn(
          `${options.platform.logScope} node audio transport cleanup after realtime startup failure did not complete: ${formatErrorMessage(cleanupError)}`,
        );
      });
      if (options.startupFailurePolicy === "owned") {
        if (!audioTransport && startedBridgeId) {
          await params.runtime.nodes
            .invoke({
              nodeId,
              command: options.nodeCommandName,
              params: { action: "stop", bridgeId: startedBridgeId },
              timeoutMs: resolveTimeoutMs("meeting-bot.chrome-transport", 5_000),
            })
            .catch((cleanupError: unknown) => {
              params.logger.warn(
                `${options.platform.logScope} node bridge cleanup after realtime startup failure did not complete: ${formatErrorMessage(cleanupError)}`,
              );
            });
        }
      } else {
        await params.runtime.nodes
          .invoke({
            nodeId,
            command: options.nodeCommandName,
            params: { action: "stopByUrl", url: params.url, mode: params.mode },
            timeoutMs: resolveTimeoutMs("meeting-bot.chrome-transport", 5_000),
          })
          .catch((cleanupError: unknown) => {
            params.logger.warn(
              `${options.platform.logScope} node meeting cleanup after realtime startup failure did not complete: ${formatErrorMessage(cleanupError)}`,
            );
          });
      }
      if (!options.preserveTrackedBrowserOnEngineFailure || !params.trackedTargetId) {
        await rollbackBrowserJoin({
          ...params,
          callBrowser,
          tab: browser.tab,
        });
      }
      throw error;
    }
  }

  async function recoverCurrentTab(params: MeetingChromeRecoveryParams<Config, Mode>) {
    const { nodeId, callBrowser } = await resolveBrowserRoute(params);
    return {
      transport: params.transport,
      ...(nodeId ? { nodeId } : {}),
      ...(await recoverMeetingBrowserTab({
        adapter: options.platform,
        callBrowser,
        captureCaptions:
          params.mode === "transcribe" ||
          resolveTranscriptsConfig(params.fullConfig?.transcripts).enabled,
        config: params.config.chrome,
        locationLabel: nodeId ? "on the selected Chrome node" : "in local Chrome",
        meetingSessionId: params.meetingSessionId,
        mode: params.mode,
        readOnly: params.readOnly,
        requestedMeetingUrl: params.url,
        trackedMeetingUrl: params.trackedMeetingUrl,
        trackedTargetId: params.trackedTargetId,
        timeoutMs: params.timeoutMs,
      })),
    };
  }

  async function leaveInBrowser(params: BrowserSessionTab<Config> & { requireLaunch?: boolean }) {
    const { callBrowser } = await resolveBrowserRoute(params);
    return await leaveMeetingWithBrowser({
      adapter: options.platform,
      callBrowser,
      launch: params.config.chrome.launch || (!params.requireLaunch && !params.tab.openedByPlugin),
      meetingSessionId: params.meetingSessionId,
      meetingUrl: params.meetingUrl,
      tab: params.tab,
      timeoutMs: params.config.chrome.joinTimeoutMs,
    });
  }

  async function readTranscript(
    params: BrowserSessionTab<Config> & { finalize?: boolean },
  ): Promise<Transcript> {
    const { callBrowser } = await resolveBrowserRoute(params);
    return await readMeetingTranscriptWithBrowser({
      adapter: options.platform,
      callBrowser,
      finalize: params.finalize === true,
      meetingUrl: params.meetingUrl,
      meetingSessionId: params.meetingSessionId,
      tab: params.tab,
      timeoutMs: Math.min(
        Math.max(1_000, params.config.chrome.joinTimeoutMs),
        resolveTimeoutMs("meeting-bot.chrome.control", 10_000),
      ),
    });
  }
  return {
    assertAudioDeviceAvailable: async (params: Parameters<typeof prepareAudioRuntime>[0]) => {
      await prepareAudioRuntime(params);
    },
    launchInChrome,
    launchOnNode,
    leaveInBrowser,
    readTranscript,
    recoverCurrentTab,
  };
}

export function createMeetingChromeTransport<
  Config extends MeetingChromeTransportConfig,
  Mode extends string,
  Health extends MeetingBrowserHealth,
  Transcript extends MeetingTranscriptSnapshot,
>(options: MeetingChromeTransportOptions<Mode, Health, Transcript>) {
  return createMeetingChromeTransportWithAudioPolicy<
    Config,
    Mode,
    Health,
    Transcript,
    CommandPairAudioBridge,
    never
  >(options, {
    local: (engine) => ({ type: "command-pair", ...engine }),
  });
}

export function createMeetingChromeTransportWithExternalAudio<
  Config extends MeetingChromeTransportConfig,
  Mode extends string,
  Health extends MeetingBrowserHealth,
  Transcript extends MeetingTranscriptSnapshot,
>(options: MeetingChromeTransportOptions<Mode, Health, Transcript>) {
  return createMeetingChromeTransportWithAudioPolicy<
    Config,
    Mode,
    Health,
    Transcript,
    CommandPairAudioBridge & Pick<MeetingAudioRuntime, "inputCommand" | "outputCommand">,
    ExternalAudioBridge
  >(options, {
    local: (engine, audio) => ({
      type: "command-pair",
      inputCommand: audio.inputCommand,
      outputCommand: audio.outputCommand,
      ...engine,
    }),
    external: () => ({ type: "external-command" }),
  });
}

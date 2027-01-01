import type { TalkCatalogResult, TalkConfigResult } from "@openclaw/gateway-protocol";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { roleScopesAllow } from "../../../../src/shared/operator-scope-compat.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { pendingReconnectReply } from "../../app/connection-bootstrap.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import {
  modelAuthEventInvalidates,
  readyVoiceByAgent,
} from "../../lib/model-auth-request-state.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { parseAgentSessionKey } from "../../lib/sessions/session-key.ts";
import {
  discoverRealtimeTalkInputs,
  observeRealtimeTalkDevices,
  type RealtimeTalkDeviceIssue,
  type RealtimeTalkInputDevice,
} from "./talk/input.ts";

type VoiceApiKeyProviders = Partial<Record<"talk" | "dictation" | "speech", string>>;

function keyed(
  group: TalkCatalogResult["realtime"] | undefined,
  ready = group?.ready,
  selected = group?.activeProvider,
) {
  return ready
    ? undefined
    : group?.providers?.find((entry) => entry.id === selected && entry.apiKeyRequired)?.id;
}

type ComposerTalkCapabilityStatus = "deferred" | "checking" | "ready" | "unavailable" | "unknown";

type SplitTalkMissing = "transcription" | "speech" | "both";

export type MicrophonePickerProps = {
  devices: RealtimeTalkInputDevice[];
  loading: boolean;
  open: boolean;
  selectedDeviceId: string;
  voiceActive: boolean;
  issue: RealtimeTalkDeviceIssue | null;
  showRealtimeCapability?: boolean;
  realtimeStatus: ComposerTalkCapabilityStatus;
  dictationStatus: ComposerTalkCapabilityStatus;
  splitTalkMissing?: SplitTalkMissing;
  onOpen: (requestPermission?: boolean) => void;
  onClose: () => void;
  onSelect: (deviceId: string) => void;
  onStartTalk?: () => void;
  onOpenTalkSettings?: () => void;
  onOpenDictationSettings?: () => void;
  apiKeyProviders?: VoiceApiKeyProviders;
  onConfigureApiKey?: (modelProvider: string | undefined) => void;
};

export class ComposerMicrophoneOwner extends EventTarget {
  devices: RealtimeTalkInputDevice[] = [];
  loading = false;
  open = false;
  issue: RealtimeTalkDeviceIssue | null = null;
  private deviceWatch: (() => void) | null = null;
  private discoveryRequest = 0;
  private catalogClient: GatewayBrowserClient | null = null;
  private catalogSessionKey: string | undefined;
  private catalogRequest = 0;
  private catalogRead?: Promise<TalkCatalogResult> | null;
  #idle?: boolean;
  #refreshAt = 0;
  #refreshDue = false;
  #borrowed = false;
  #failed = false;
  #automaticRead?: ReturnType<typeof readyVoiceByAgent>;

  readonly readDictationReady = async () => {
    this.#automaticRead = undefined;
    const status = this.dictationStatus;
    if (status === "deferred") {
      return status;
    }
    const prior = this.catalogRead;
    const retry = this.#failed
      ? !(await prior?.catch(() => null))?.transcription?.ready
      : status === "unavailable" || status === "unknown";
    if (retry && prior === this.catalogRead) {
      void this.loadCatalog();
    }
    for (;;) {
      const read = this.catalogRead;
      const catalog = await read?.catch(() => (read === this.catalogRead ? read : undefined));
      if (this.catalogRead === null) {
        void this.loadCatalog();
      }
      if (read === this.catalogRead) {
        return catalog?.transcription?.ready;
      }
    }
  };
  private stopFocus: (() => void) | undefined;
  #stopEvents?: () => void;
  canConfigure = true;
  realtimeStatus: ComposerTalkCapabilityStatus = "unknown";
  dictationStatus: ComposerTalkCapabilityStatus = "unknown";
  apiKeyProviders: VoiceApiKeyProviders = {};
  splitTalkMissing: SplitTalkMissing | undefined;

  subscribe(listener: () => void) {
    return listen(this, "change", listener);
  }

  private notify() {
    this.dispatchEvent(new Event("change"));
  }

  syncCatalog(
    client: GatewayBrowserClient | null,
    connected: boolean,
    sessionKey?: string,
    idle?: boolean,
    gateway?: ApplicationGateway,
  ): void {
    const canRead = hasOperatorReadAccess(client?.auth ?? null);
    const externalCatalog = parseCatalogSessionKey(sessionKey) !== null;
    const canDictate =
      Boolean(sessionKey) &&
      roleScopesAllow({
        role: client?.auth?.role ?? "operator",
        requestedScopes: ["operator.sessions.write"],
        allowedScopes: client?.auth?.scopes ?? [],
      });
    const active = connected && !externalCatalog && (canRead || canDictate) ? client : null;
    const switching = sessionKey !== this.catalogSessionKey;
    const previous = this.#idle;
    this.#idle = idle && canRead;
    if (active === this.catalogClient && canRead === this.canConfigure && !switching) {
      if (
        this.#idle &&
        !previous &&
        !this.open &&
        (this.realtimeStatus === "unknown" || this.#refreshDue)
      ) {
        void this.loadCatalog(true);
      }
      return;
    }
    this.stopFocus?.();
    this.stopFocus = undefined;
    this.#stopEvents?.();
    this.#stopEvents = undefined;
    this.#automaticRead = undefined;
    this.canConfigure = canRead;
    this.catalogClient = active;
    this.catalogSessionKey = sessionKey;
    this.catalogRequest++;
    this.#refreshDue = false;
    this.#borrowed = false;
    this.#failed = false;
    this.catalogRead = undefined;
    this.realtimeStatus = externalCatalog ? "deferred" : canRead ? "unknown" : "unavailable";
    this.dictationStatus = canDictate && !externalCatalog ? "unknown" : this.realtimeStatus;
    this.apiKeyProviders = {};
    this.splitTalkMissing = undefined;
    if (!active) {
      if (sessionKey) {
        this.notify();
      }
      return;
    }
    const refresh = () => void this.loadCatalog(!this.open);
    const retry = () => (!this.open || this.#failed ? refresh() : undefined);
    const focus = idle === undefined ? refresh : () => queueMicrotask(retry);
    this.stopFocus = listen(window, "focus", focus);
    const agentId = parseAgentSessionKey(sessionKey)?.agentId;
    this.#stopEvents = gateway?.subscribeEvents((event) => {
      const settings = event.event === "config.changed" || event.event === "plugins.changed";
      const auth = modelAuthEventInvalidates(event, agentId);
      if (this.catalogRead !== undefined && (settings || auth)) {
        this.#automaticRead = undefined;
        this.catalogRead = null;
        if (auth && !this.open && asNullableRecord(event.payload)?.modelCatalogChanged === true) {
          return;
        }
        this.catalogRequest++;
        this.realtimeStatus = this.dictationStatus = "unknown";
        queueMicrotask(refresh);
        this.notify();
      }
    });
    const ready = switching && canRead && !this.open && readyVoiceByAgent(active).get(agentId);
    this.#refreshAt = ready ? ready.refreshAt : 0;
    if (ready && Date.now() < this.#refreshAt) {
      this.catalogRead = ready.read;
      this.#borrowed = true;
      this.realtimeStatus = this.dictationStatus = "ready";
    }
    if (this.catalogRead || (this.#idle === false && !this.open)) {
      this.notify();
    } else {
      refresh();
    }
  }

  readonly handleOpen = (requestPermission = true): void => {
    if (this.open) {
      return;
    }
    this.open = true;
    this.deviceWatch ??= observeRealtimeTalkDevices(() => void this.discover(requestPermission));
    void this.discover(requestPermission);
    void this.loadCatalog();
  };

  readonly handleClose = (): void => {
    if (!this.open) {
      return;
    }
    this.release();
    this.open = false;
    this.notify();
  };

  release(): void {
    this.deviceWatch?.();
    this.deviceWatch = null;
  }

  dispose(): void {
    this.syncCatalog(null, false);
    this.release();
    this.discoveryRequest++;
    this.open = false;
    this.loading = false;
  }

  private readonly discover = async (requestPermission: boolean): Promise<void> => {
    this.loading = true;
    this.issue = null;
    const request = ++this.discoveryRequest;
    this.notify();
    const result = await discoverRealtimeTalkInputs(
      () => requestPermission && this.open && request === this.discoveryRequest,
    ).catch(() => ({ devices: [], issue: "failed" as const }));
    if (request !== this.discoveryRequest) {
      return;
    }
    this.devices = result.devices;
    this.issue = result.issue;
    this.loading = false;
    this.notify();
  };

  private setCatalogChecking(checking: boolean): void {
    for (const field of ["realtimeStatus", "dictationStatus"] as const) {
      if (this[field] === (checking ? "unknown" : "checking")) {
        this[field] = checking ? "checking" : "unknown";
      }
    }
  }

  private async loadCatalog(automatic = false): Promise<void> {
    const client = this.catalogClient;
    if (!client) {
      return;
    }
    const managed = this.#idle !== undefined;
    if (automatic && managed) {
      const owner = this.catalogRequest;
      await Promise.resolve();
      if (owner !== this.catalogRequest) {
        return;
      }
    }
    const fresh =
      Date.now() < this.#refreshAt &&
      (this.catalogRead !== null || this.realtimeStatus === "unavailable");
    if (managed && (this.#automaticRead || (automatic && (!this.#idle || fresh)))) {
      if (!this.#automaticRead && !fresh) {
        this.#refreshDue = true;
      }
      return;
    }
    if (
      automatic &&
      this.#automaticRead &&
      this.realtimeStatus === "ready" &&
      this.dictationStatus === "ready" &&
      this.#automaticRead === readyVoiceByAgent(client)
    ) {
      return;
    }
    this.#automaticRead = undefined;
    const request = ++this.catalogRequest;
    const reply = automatic && pendingReconnectReply(client);
    if (reply && (!(await reply) || request !== this.catalogRequest || this.#idle === false)) {
      return;
    }
    const agentId = parseAgentSessionKey(this.catalogSessionKey)?.agentId;
    const readyVoice = readyVoiceByAgent(client);
    this.#automaticRead = automatic || managed ? readyVoice : undefined;
    this.#failed = false;
    this.#refreshAt = 0;
    const preserveReady =
      this.#refreshDue &&
      !this.#borrowed &&
      this.catalogRead !== null &&
      this.realtimeStatus === "ready";
    const previousDictation = this.dictationStatus;
    const previousProviders = this.apiKeyProviders;
    if (this.#refreshDue) {
      this.realtimeStatus = "unknown";
      this.#refreshDue = false;
    }
    let cold = false;
    let share = false;
    readyVoice.delete(agentId);
    if (this.catalogRead === null) {
      this.realtimeStatus = this.dictationStatus = "unknown";
    }
    this.setCatalogChecking(true);
    this.notify();
    try {
      this.catalogRead = client.request<TalkCatalogResult>(
        "talk.catalog",
        this.catalogSessionKey === undefined ? {} : { sessionKey: this.catalogSessionKey },
      );
      const [catalog, config] = await Promise.all([
        this.catalogRead,
        this.canConfigure
          ? client.request<TalkConfigResult>("talk.config", {})
          : Promise.resolve(null),
      ]);
      if (request !== this.catalogRequest) {
        return;
      }
      const talk = config?.config?.talk;
      this.dictationStatus = catalog.transcription?.ready === true ? "ready" : "unavailable";
      const split = talk?.realtime?.mode === "stt-tts";
      const dictation = keyed(catalog.transcription);
      this.apiKeyProviders = { talk: split ? dictation : keyed(catalog.realtime), dictation };
      if (!config) {
        this.realtimeStatus = "unavailable";
        return;
      }
      if (!split) {
        this.splitTalkMissing = undefined;
        this.realtimeStatus = catalog.realtime?.ready === true ? "ready" : "unavailable";
        share = this.realtimeStatus === "ready" && this.dictationStatus === "ready";
        cold = Boolean(catalog.realtime?.activeProvider && !catalog.realtime.ready);
        return;
      }
      let speechProvider = catalog.speech.activeProvider;
      let speechReady: boolean;
      if (talk.provider || talk.resolved?.provider) {
        speechReady = catalog.speech.providers.some(
          (provider) => provider.id === speechProvider && provider.configured,
        );
      } else {
        const status = await client.request<{
          provider: string;
          providerStates: Array<{ id: string; configured: boolean }>;
          fallbackProviders: string[];
        }>("tts.status", {});
        speechProvider = status.provider;
        speechReady =
          status.providerStates.some(
            (provider) => provider.id === status.provider && provider.configured,
          ) || status.fallbackProviders.length > 0;
      }
      if (request === this.catalogRequest) {
        if (!this.apiKeyProviders.talk) {
          this.apiKeyProviders.speech = keyed(catalog.speech, speechReady, speechProvider);
        }
        const transcriptionReady = this.dictationStatus === "ready";
        const coldMic =
          !transcriptionReady &&
          (catalog.transcription?.activeProvider ||
            catalog.transcription?.source === "media-understanding");
        cold = Boolean(coldMic || (!speechReady && speechProvider));
        this.splitTalkMissing = transcriptionReady
          ? speechReady
            ? undefined
            : "speech"
          : speechReady
            ? "transcription"
            : "both";
        this.realtimeStatus = this.splitTalkMissing ? "unavailable" : "ready";
      }
    } catch {
      if (request === this.catalogRequest) {
        this.#failed = managed;
        this.setCatalogChecking(false);
        if (preserveReady && this.catalogRead !== null) {
          this.realtimeStatus = "ready";
          this.dictationStatus = previousDictation;
          this.apiKeyProviders = previousProviders;
        }
      }
    } finally {
      if (request === this.catalogRequest) {
        this.#automaticRead = undefined;
        if (this.catalogRead && !this.#failed && !cold) {
          this.#borrowed = false;
          this.#refreshAt = Date.now() + 30_000;
          if (share && agentId) {
            readyVoice.set(agentId, { read: this.catalogRead, refreshAt: this.#refreshAt });
          }
        }
        this.notify();
      }
    }
  }
}

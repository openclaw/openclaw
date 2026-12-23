import type { TalkCatalogResult, TalkConfigResult } from "@openclaw/gateway-protocol";
import { roleScopesAllow } from "../../../../src/shared/operator-scope-compat.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { pendingReconnectReply } from "../../app/connection-bootstrap.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import { readyVoiceByAgent } from "../../lib/model-auth-request-state.ts";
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

type CatalogEntries = TalkCatalogResult["realtime"]["providers"] | undefined;
const keyed = (entries: CatalogEntries, ready?: boolean, selected?: string) =>
  ready ? undefined : entries?.find((entry) => entry.id === selected && entry.apiKeyRequired)?.id;

function voiceApiKeyProviders({ realtime, transcription }: TalkCatalogResult, speechMode: boolean) {
  const dictation = keyed(
    transcription?.providers,
    transcription?.ready,
    transcription?.activeProvider,
  );
  return {
    talk: speechMode
      ? dictation
      : keyed(realtime?.providers, realtime?.ready, realtime?.activeProvider),
    dictation,
  };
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
  private catalogConnected = false;
  private catalogSessionKey: string | undefined;
  private catalogRequest = 0;
  private catalogRead?: Promise<TalkCatalogResult>;

  readonly readDictationReady = async () => {
    if (this.dictationStatus === "deferred") {
      return "deferred" as const;
    }
    if (this.dictationStatus === "unavailable" || this.dictationStatus === "unknown") {
      void this.loadCatalog();
    }
    for (;;) {
      const read = this.catalogRead;
      const catalog = await read;
      if (read === this.catalogRead) {
        return catalog?.transcription?.ready;
      }
    }
  };
  private stopFocus: (() => void) | undefined;
  canConfigure = true;
  realtimeStatus: ComposerTalkCapabilityStatus = "unknown";
  dictationStatus: ComposerTalkCapabilityStatus = "unknown";
  apiKeyProviders: VoiceApiKeyProviders = {};
  splitTalkMissing: SplitTalkMissing | undefined;
  private readonly refreshOnFocus = (): void => void this.loadCatalog(!this.open);

  subscribe(listener: () => void) {
    return listen(this, "change", listener);
  }

  syncCatalog(client: GatewayBrowserClient | null, connected: boolean, sessionKey?: string): void {
    const canRead = hasOperatorReadAccess(client?.auth ?? null);
    const externalCatalog = parseCatalogSessionKey(sessionKey) !== null;
    const canDictate =
      Boolean(sessionKey) &&
      roleScopesAllow({
        role: client?.auth?.role ?? "operator",
        requestedScopes: ["operator.sessions.write"],
        allowedScopes: client?.auth?.scopes ?? [],
      });
    const catalogConnected = connected && !externalCatalog && (canRead || canDictate);
    if (
      client === this.catalogClient &&
      catalogConnected === this.catalogConnected &&
      canRead === this.canConfigure &&
      sessionKey === this.catalogSessionKey
    ) {
      return;
    }
    this.stopFocus?.();
    this.stopFocus = undefined;
    this.canConfigure = canRead;
    this.catalogClient = client;
    this.catalogConnected = catalogConnected;
    this.catalogSessionKey = sessionKey;
    this.catalogRequest++;
    this.catalogRead = undefined;
    this.realtimeStatus = externalCatalog ? "deferred" : canRead ? "unknown" : "unavailable";
    this.dictationStatus = canDictate && !externalCatalog ? "unknown" : this.realtimeStatus;
    this.apiKeyProviders = {};
    this.splitTalkMissing = undefined;
    if (!client || !catalogConnected) {
      if (externalCatalog) {
        this.dispatchEvent(new Event("change"));
      }
      return;
    }
    this.stopFocus = listen(window, "focus", this.refreshOnFocus);
    const agentId = parseAgentSessionKey(sessionKey)?.agentId;
    const ready = canRead ? readyVoiceByAgent(client).get(agentId) : undefined;
    if (ready) {
      this.catalogRead = ready;
      this.realtimeStatus = this.dictationStatus = "ready";
      this.dispatchEvent(new Event("change"));
      return;
    }
    void this.loadCatalog(!this.open);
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
    this.dispatchEvent(new Event("change"));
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
    this.dispatchEvent(new Event("change"));
    const result = await discoverRealtimeTalkInputs(
      () => requestPermission && this.open && request === this.discoveryRequest,
    ).catch(() => ({ devices: [], issue: "failed" as const }));
    if (request !== this.discoveryRequest) {
      return;
    }
    this.devices = result.devices;
    this.issue = result.issue;
    this.loading = false;
    this.dispatchEvent(new Event("change"));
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
    if (!client || !this.catalogConnected) {
      return;
    }
    const request = ++this.catalogRequest;
    const reply = automatic && pendingReconnectReply(client);
    if (reply && (!(await reply) || request !== this.catalogRequest)) {
      return;
    }
    const agentId = parseAgentSessionKey(this.catalogSessionKey)?.agentId;
    const readyVoice = readyVoiceByAgent(client);
    readyVoice.delete(agentId);
    this.setCatalogChecking(true);
    this.dispatchEvent(new Event("change"));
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
      this.apiKeyProviders = voiceApiKeyProviders(catalog, talk?.realtime?.mode === "stt-tts");
      if (!config) {
        this.realtimeStatus = "unavailable";
        return;
      }
      if (talk?.realtime?.mode !== "stt-tts") {
        this.splitTalkMissing = undefined;
        this.realtimeStatus = catalog.realtime?.ready === true ? "ready" : "unavailable";
        if (agentId && this.realtimeStatus === "ready" && this.dictationStatus === "ready") {
          readyVoice.set(agentId, this.catalogRead);
        }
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
          this.apiKeyProviders.speech = keyed(
            catalog.speech.providers,
            speechReady,
            speechProvider,
          );
        }
        const transcriptionReady = this.dictationStatus === "ready";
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
        this.setCatalogChecking(false);
      }
    } finally {
      if (request === this.catalogRequest) {
        this.dispatchEvent(new Event("change"));
      }
    }
  }
}

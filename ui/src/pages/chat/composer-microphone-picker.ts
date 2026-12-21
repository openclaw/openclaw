import type { TalkCatalogResult, TalkConfigResult } from "@openclaw/gateway-protocol";
import { roleScopesAllow } from "../../../../src/shared/operator-scope-compat.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { pendingReconnectReply } from "../../app/connection-bootstrap.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import { listen } from "../../lib/reactive/listener.ts";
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

type ComposerTalkCapabilityStatus = "checking" | "ready" | "unavailable" | "unknown";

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

type SharedTalkReadEntry = {
  promise: Promise<unknown>;
  owners: Set<object>;
};
const inFlightTalkReads = new WeakMap<object, Map<string, SharedTalkReadEntry>>();

function releaseSharedTalkRpc(client: GatewayBrowserClient | null, owner: object): void {
  if (!client) {
    return;
  }
  const byClient = inFlightTalkReads.get(client);
  if (!byClient) {
    return;
  }
  for (const [key, entry] of byClient) {
    entry.owners.delete(owner);
    if (entry.owners.size === 0) {
      byClient.delete(key);
    }
  }
}

function readSharedTalkRpc<T>(
  client: GatewayBrowserClient,
  owner: object,
  method: "talk.catalog" | "talk.config",
  params: Record<string, unknown>,
): Promise<T> {
  const key = `${method}:${JSON.stringify(params)}`;
  let byClient = inFlightTalkReads.get(client);
  if (!byClient) {
    byClient = new Map();
    inFlightTalkReads.set(client, byClient);
  }
  const existing = byClient.get(key);
  if (existing) {
    existing.owners.add(owner);
    return existing.promise as Promise<T>;
  }
  const promise = client.request<T>(method, params);
  const entry: SharedTalkReadEntry = { promise, owners: new Set([owner]) };
  byClient.set(key, entry);
  const cleanup = () => {
    if (byClient.get(key) === entry) {
      byClient.delete(key);
    }
  };
  void promise.then(cleanup, cleanup);
  return promise;
}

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
    if (this.dictationStatus === "unavailable" || this.dictationStatus === "unknown") {
      void this.loadCatalog();
    }
    return (await this.catalogRead)?.transcription?.ready;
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
    const canDictate =
      Boolean(sessionKey) &&
      roleScopesAllow({
        role: client?.auth?.role ?? "operator",
        requestedScopes: ["operator.sessions.write"],
        allowedScopes: client?.auth?.scopes ?? [],
      });
    const catalogConnected = connected && (canRead || canDictate);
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
    this.realtimeStatus = canRead ? "unknown" : "unavailable";
    this.dictationStatus = canRead || canDictate ? "unknown" : "unavailable";
    this.apiKeyProviders = {};
    this.splitTalkMissing = undefined;
    if (!client || !catalogConnected) {
      return;
    }
    this.stopFocus = listen(window, "focus", this.refreshOnFocus);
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
    releaseSharedTalkRpc(this.catalogClient, this);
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
    this.setCatalogChecking(true);
    this.dispatchEvent(new Event("change"));
    try {
      this.catalogRead = readSharedTalkRpc<TalkCatalogResult>(
        client,
        this,
        "talk.catalog",
        this.catalogSessionKey === undefined ? {} : { sessionKey: this.catalogSessionKey },
      );
      const [catalog, config] = await Promise.all([
        this.catalogRead,
        this.canConfigure
          ? readSharedTalkRpc<TalkConfigResult>(client, this, "talk.config", {})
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

import type { RouteLocation } from "@openclaw/uirouter";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { waitForGatewayClient } from "../../app/gateway-readiness.ts";
import { listen } from "../../lib/reactive/listener.ts";
import type { SessionCreateParams } from "../../lib/sessions/create.ts";
import { sessionNavigationTarget } from "../../lib/sessions/route-navigation.ts";
import { generateUUID } from "../../lib/uuid.ts";
import type { CreationComposer } from "./creation-composer.ts";
import { beginInstantThreadNavigation } from "./instant-thread-navigation.ts";
import {
  retainInstantThreadRestore,
  type InstantThreadRestore,
  type RetainedNewSessionDraft,
} from "./instant-thread-restore.ts";

const active = new WeakMap<ApplicationContext, InstantThreadHandoff>();

export function prepareInstantThreadHandoff(options: {
  context: ApplicationContext;
  params: SessionCreateParams;
  resumed: boolean;
  enabled: boolean;
  agentId: string;
  retainDraft: (() => RetainedNewSessionDraft | undefined) | undefined;
  message: Parameters<ApplicationContext["chatSubmissions"]["beginCreate"]>[0]["message"];
  composer?: CreationComposer;
}): (() => InstantThreadHandoff | undefined) | undefined {
  const { context, params, agentId, retainDraft } = options;
  if (!options.enabled || !context.gateway.snapshot.hello?.auth?.recoveryScope || !retainDraft) {
    return undefined;
  }
  const key =
    (options.resumed ? params.key : undefined) ??
    `agent:${agentId}:dashboard:${params.incognito ? "incognito-" : ""}${generateUUID()}`;
  if (!options.resumed) {
    params.key = key;
  }
  return () => {
    const draft = retainDraft();
    return draft
      ? new InstantThreadHandoff(
          context,
          key,
          agentId,
          draft,
          options.message,
          options.composer,
          params.displayName,
          params.category,
        )
      : undefined;
  };
}

export class InstantThreadHandoff {
  private readonly creation;
  private readonly client;
  private readonly hello;
  private readonly gatewayUrl;
  private readonly recoveryScope;
  private readonly presentationScope;
  private readonly previousSessionKey: ApplicationContext["gateway"]["snapshot"]["sessionKey"];
  private readonly previousAgentId: ApplicationContext["agentSelection"]["state"]["selectedId"];
  private readonly returnLocation: RouteLocation;
  private readonly transition;
  private stopGateway = () => {};
  private clearPendingCreate = () => {};
  private disposed = false;
  private admittedSelection: { key: string; agentId: string } | undefined;
  private readonly lifetime = new AbortController();
  private rollingBack: Promise<void> | undefined;

  constructor(
    private readonly context: ApplicationContext,
    readonly key: string,
    agentId: string,
    private readonly draft: RetainedNewSessionDraft,
    message: Parameters<ApplicationContext["chatSubmissions"]["beginCreate"]>[0]["message"],
    composer?: CreationComposer,
    displayName?: string,
    category?: string,
  ) {
    this.creation = { sessionKey: key, admitted: false };
    this.client = context.gateway.snapshot.client;
    this.hello = context.gateway.snapshot.hello;
    this.gatewayUrl = context.gateway.connection.gatewayUrl;
    this.recoveryScope = this.hello?.auth?.recoveryScope;
    this.presentationScope = gatewayPresentationScope(context.gateway);
    const previous = active.get(context);
    this.previousSessionKey = context.gateway.snapshot.sessionKey;
    this.previousAgentId = context.agentSelection.state.selectedId;
    previous?.dispose();
    this.returnLocation = {
      pathname: globalThis.location.pathname,
      search: globalThis.location.search,
      hash: globalThis.location.hash,
    };
    active.set(context, this);
    const options = sessionNavigationTarget({
      context,
      face: "chat",
      sessionKey: key,
      agentId,
      exactKey: true,
    }).options;
    const target = { pathname: options.pathname, search: "", hash: "" };
    this.clearPendingCreate = context.chatSubmissions.beginCreate({
      creation: this.creation,
      message,
      composer,
      displayName,
      category,
      canDisplay: () => this.canDisplay(),
    });
    this.transition = beginInstantThreadNavigation(context, "chat", target);
    listen(this.transition.signal, "abort", () => this.dispose(), {
      once: true,
      signal: this.lifetime.signal,
    });
    this.stopGateway = context.gateway.subscribe(() => {
      const snapshot = context.gateway.snapshot;
      if (
        snapshot.phase !== "connected" ||
        snapshot.hello !== this.hello ||
        snapshot.client !== this.client ||
        context.gateway.connection.gatewayUrl !== this.gatewayUrl ||
        snapshot.hello?.auth?.recoveryScope !== this.recoveryScope
      ) {
        if (
          snapshot.phase !== "connected" &&
          context.gateway.connection.gatewayUrl === this.gatewayUrl
        ) {
          draft.synchronizeGateway();
        }
        void this.rollback();
      }
    });
  }

  private sameIdentity() {
    const { gateway } = this.context;
    return (
      Boolean(this.recoveryScope) &&
      gateway.connection.gatewayUrl === this.gatewayUrl &&
      gateway.snapshot.phase === "connected" &&
      gateway.snapshot.hello?.auth?.recoveryScope === this.recoveryScope
    );
  }

  private canDisplay() {
    return (
      gatewayPresentationScope(this.context.gateway) === this.presentationScope &&
      this.context.gateway.connection.gatewayUrl === this.gatewayUrl &&
      (this.context.gateway.snapshot.phase !== "connected" || this.sameIdentity())
    );
  }

  private liveConnection() {
    return (
      this.sameIdentity() &&
      this.context.gateway.snapshot.client === this.client &&
      this.context.gateway.snapshot.hello === this.hello
    );
  }

  private ownsSelection() {
    const sessionKey = this.admittedSelection?.key ?? this.previousSessionKey;
    const agentId = this.admittedSelection?.agentId ?? this.previousAgentId;
    return (
      this.context.gateway.snapshot.sessionKey === sessionKey &&
      this.context.agentSelection.state.selectedId === agentId
    );
  }

  async waitForReady() {
    await this.transition.ready;
  }

  isCurrent() {
    return (
      !this.disposed &&
      !this.rollingBack &&
      active.get(this.context) === this &&
      this.transition.isActive() &&
      this.liveConnection() &&
      this.ownsSelection()
    );
  }

  rollback(): Promise<void> {
    this.rollingBack ??= this.restore();
    return this.rollingBack;
  }

  private async restore() {
    await this.transition.ready;
    try {
      await waitForGatewayClient(this.context.gateway, this.lifetime.signal);
    } catch {
      return;
    }
    if (this.disposed || active.get(this.context) !== this || !this.transition.isActive()) {
      return;
    }
    const sameOwner = this.sameIdentity() && this.ownsSelection();
    this.transition.dispose();
    this.stopGateway();
    const restoredAgentId = this.context.agentSelection.state.selectedId;
    const restore: InstantThreadRestore = {
      draft: this.draft,
      search: this.returnLocation.search ?? "",
      owns: () => active.get(this.context) === this && !this.disposed && this.sameIdentity(),
      canDisplay: () =>
        this.canDisplay() && this.context.agentSelection.state.selectedId === restoredAgentId,
    };
    let clearRestore = () => {};
    if (sameOwner) {
      this.draft.synchronizeGateway();
      clearRestore = retainInstantThreadRestore(this.context, restore);
    }
    try {
      const rollback = beginInstantThreadNavigation(
        this.context,
        "new-session",
        this.returnLocation,
      );
      await rollback.ready;
      await new Promise<void>((resolve) => {
        globalThis.setTimeout(resolve, 0);
      });
      rollback.dispose();
    } finally {
      clearRestore();
      this.dispose();
    }
  }

  admitted(key: string, agentId: string) {
    this.admittedSelection = { key, agentId };
    if (!this.disposed && key === this.key) {
      this.creation.admitted = true;
      this.clearPendingCreate();
    }
  }

  commit() {
    if (
      this.disposed ||
      this.rollingBack ||
      !this.transition.isActive() ||
      !this.liveConnection()
    ) {
      return false;
    }
    this.transition.dispose();
    this.stopGateway();
    return true;
  }

  async finish() {
    await this.rollingBack;
    this.dispose();
  }

  dispose() {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.lifetime.abort();
    this.clearPendingCreate();
    this.transition.dispose();
    this.stopGateway();
    if (active.get(this.context) === this) {
      active.delete(this.context);
    }
    this.draft.release();
  }
}

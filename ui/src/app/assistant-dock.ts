import type { ChatWorkContext } from "../../../packages/gateway-protocol/src/chat-work-context.js";
import type { ControlUiHost } from "../../../src/plugin-sdk/control-ui.js";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import type { GatewaySessionRow } from "../api/types.ts";
import type { ChatSelectionAnnotation } from "../lib/chat/chat-types.ts";
import type { ChatPaneElement } from "../pages/chat/chat-pane-elements.ts";

type SessionParams = Parameters<NonNullable<ControlUiHost["dock"]>["openSession"]>[0];

export type HomeSelectionTarget = (
  sourceNode?: Node | null,
) => ((annotation: ChatSelectionAnnotation) => boolean) | undefined;

type HomePageSelection = {
  sourceKey: string;
  sessionKey: string;
  agentId: string;
  session?: GatewaySessionRow;
  pane: (key: string) => ChatPaneElement | undefined;
  open: (onNavigate: (ready: Promise<void>) => void) => void;
};

export type AssistantDockOwner = {
  openSession: (params: SessionParams, activation: object) => void;
  closeSession: (activation?: object) => void;
  readonly openSessionKey: string | null;
  readonly pageSession?: {
    paneKey: string;
    params: SessionParams;
    source?: ChatWorkContext;
    removeReference(): void;
  };
  readonly homeOpen?: boolean;
  resolveHomePageSelection?: (source: Node) => HomePageSelection | undefined;
  openHomePage: () => void;
};

export class AssistantDock {
  private owner: AssistantDockOwner | undefined;
  private homeSelectionTarget: HomeSelectionTarget | undefined;
  private readonly listeners = createChangeListeners();

  attach(owner: AssistantDockOwner): () => void {
    this.owner = owner;
    this.notify();
    return () => {
      if (this.owner === owner) {
        this.owner = undefined;
        this.notify();
      }
    };
  }

  attachHomeSelectionTarget(target: HomeSelectionTarget): () => void {
    this.homeSelectionTarget = target;
    this.notify();
    return () => {
      if (this.homeSelectionTarget === target) {
        this.homeSelectionTarget = undefined;
        this.notify();
      }
    };
  }

  openSession(params: SessionParams, activation: object): void {
    if (!this.owner) {
      throw new Error("Couldn’t open the session dock. Reopen the Control UI and try again.");
    }
    this.owner.openSession(params, activation);
  }

  openHomePage(): void {
    this.owner?.openHomePage();
  }

  close(activation?: object): void {
    this.owner?.closeSession(activation);
  }

  get openSessionKey(): string | null {
    return this.owner?.openSessionKey ?? null;
  }

  get pageSession() {
    return this.owner?.pageSession;
  }

  get homeOpen(): boolean {
    return this.owner?.homeOpen === true;
  }

  resolveHomeSelection(sourceNode?: Node | null) {
    return this.homeOpen ? this.homeSelectionTarget?.(sourceNode) : undefined;
  }

  get resolveHomePageSelection() {
    return this.owner?.resolveHomePageSelection;
  }

  readonly subscribe = this.listeners.subscribe;

  readonly notify = this.listeners.publish;
}

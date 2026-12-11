import type { ControlUiHost } from "../../../src/plugin-sdk/control-ui.js";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import type { ChatSelectionAnnotation } from "../lib/chat/chat-types.ts";

type SessionParams = Parameters<NonNullable<ControlUiHost["dock"]>["openSession"]>[0];

export type HomeSelectionTarget = (
  sourceNode?: Node | null,
) => ((annotation: ChatSelectionAnnotation) => boolean) | undefined;

export type AssistantDockOwner = {
  openSession: (params: SessionParams, activation: object) => void;
  closeSession: (activation?: object) => void;
  readonly openSessionKey: string | null;
  readonly homeOpen?: boolean;
};

/** Application-local adapter. The mounted assistant panel owns all dock state. */
export class AssistantDock {
  private owner: AssistantDockOwner | undefined;
  private navigationClosing = false;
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

  close(activation?: object): void {
    this.owner?.closeSession(activation);
  }

  prepareNavigationClose(): () => void {
    this.navigationClosing = true;
    return () => {
      this.navigationClosing = false;
    };
  }

  consumeNavigationClose(): boolean {
    const closing = this.navigationClosing;
    this.navigationClosing = false;
    return closing;
  }

  get openSessionKey(): string | null {
    return this.owner?.openSessionKey ?? null;
  }

  get homeOpen(): boolean {
    return this.owner?.homeOpen === true;
  }

  resolveHomeSelection(sourceNode?: Node | null) {
    return this.homeOpen ? this.homeSelectionTarget?.(sourceNode) : undefined;
  }

  readonly subscribe = this.listeners.subscribe;

  readonly notify = this.listeners.publish;
}

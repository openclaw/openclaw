import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { createMemo, createSignal, useContext } from "solid-js";
import { completionMessageId } from "../../../../../src/shared/web-push-completion.js";
import { webPushReadChecks } from "../../../app/web-push-delivery.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { createIntersectionObserver } from "../../../lib/reactive/observers.ts";
import { createDocumentVisibility } from "../../../lib/reactive/platform.ts";
import { projectOwner } from "../../../lib/reactive/projection.ts";
import {
  assistantMessageCanOwnTurnActions,
  hasTerminalRunOutcome,
} from "../chat-assistant-reply.ts";
import { usePanePresentation } from "../chat-pane-presentation.ts";
import type { GroupedMessageOptions } from "./chat-message-bubble-options.ts";
import { TranscriptReadPresentation } from "./chat-transcript-read-presentation.ts";

export function createChatCompletionReadRef(
  message: () => unknown,
  options: () => GroupedMessageOptions,
) {
  const app = useOptionalApplication();
  const rowPresented = useContext(TranscriptReadPresentation);
  const panePresented = usePanePresentation(() => options().transcriptVisible ?? false);
  const visible = createDocumentVisibility();
  const modalClear = projectOwner(webPushReadChecks, () => !document.openClawModalLayers?.size);
  const [element, setElement] = createSignal<HTMLElement>();
  let intersecting: HTMLElement | undefined;
  const completion = createMemo(() => {
    const value = message();
    const identity = readSessionMessageIdentity(value);
    const messageId = completionMessageId(identity);
    const opts = options();
    if (
      !app ||
      !opts.agentId ||
      !opts.sessionKey ||
      !identity?.runId ||
      !messageId ||
      opts.isStreaming ||
      opts.isForwarded ||
      opts.searchResult ||
      asNullableRecord(asNullableRecord(value)?.["__openclaw"])?.catalogTruncated === true ||
      (opts.assistantMessageDisclosure && !opts.assistantMessageDisclosure.expanded) ||
      !assistantMessageCanOwnTurnActions(value) ||
      !hasTerminalRunOutcome(value, identity.runId)
    ) {
      return null;
    }
    return { agentId: opts.agentId, sessionKey: opts.sessionKey, runId: identity.runId, messageId };
  });
  const presented = () =>
    rowPresented() &&
    panePresented() &&
    (options().completionReadAllowed?.() ?? true) &&
    options().presented === true &&
    visible() &&
    document.visibilityState === "visible" &&
    modalClear.read();
  createIntersectionObserver(
    () => {
      const target = element();
      if (!target || !completion() || !presented()) {
        return [];
      }
      intersecting = undefined;
      return [target];
    },
    (entries) => {
      const target = element();
      const identity = completion();
      const entry = entries.findLast((candidate) => candidate.target === target);
      if (!entry) {
        return;
      }
      intersecting =
        entry.isIntersecting &&
        entry.intersectionRect.width > 0 &&
        entry.intersectionRect.height > 0
          ? target
          : undefined;
      if (!identity || !target || !target.isConnected || !presented() || intersecting !== target) {
        return;
      }
      app?.webPush.viewed(
        identity,
        () =>
          presented() &&
          target.isConnected &&
          element() === target &&
          intersecting === target &&
          completion() === identity,
      );
    },
    { threshold: Number.EPSILON },
  );
  return elementRef((target: HTMLElement) => {
    setElement(target);
    return () => {
      intersecting = undefined;
    };
  });
}

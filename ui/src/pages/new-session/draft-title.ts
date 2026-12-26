import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { isThinTitleOpening } from "../../../../src/shared/session-title-opening.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { isTarget, routeKey } from "./catalog-target.ts";
import type { DraftPlaceState } from "./draft-place-state.ts";
import type { DraftSubmissionFlow } from "./draft-submission-flow.ts";
import type { NewSessionRouteData } from "./location.ts";

type DraftTitleInput = {
  client: Pick<GatewayBrowserClient, "request">;
  agentId: string;
  ownerKey?: string;
  message: string;
  model?: string;
};

const TITLE_MESSAGE_LIMIT = 1_000;

function sameDraft(left: DraftTitleInput | null, right: DraftTitleInput | null): boolean {
  return (
    left?.client === right?.client &&
    left?.agentId === right?.agentId &&
    left?.ownerKey === right?.ownerKey &&
    (left && truncateUtf16Safe(left.message, TITLE_MESSAGE_LIMIT)) ===
      (right && truncateUtf16Safe(right.message, TITLE_MESSAGE_LIMIT)) &&
    left?.model === right?.model
  );
}

export function createNewSessionTitle(
  read: () => {
    context: ApplicationContext | undefined;
    data: NewSessionRouteData | undefined;
    place: DraftPlaceState;
    submission: DraftSubmissionFlow;
    dictating: boolean;
  },
) {
  let current: DraftTitleInput | null = null;
  let lastObserved: DraftTitleInput | null = null;
  let title: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = false;
  let editedWhileActive = false;
  let pending = false;
  let readyAt = 0;
  let disposed = false;
  let composing = false;
  let submitted: DraftTitleInput | null = null;

  return {
    dispose() {
      disposed = true;
      sync(null);
      submitted = null;
    },
    synchronize: () => sync(readInput()),
    setComposing(value: boolean) {
      composing = value;
      sync(readInput());
    },
    takePreparedTitle(): string | undefined {
      const next = readInput();
      const prepared = sameDraft(current, next) ? (title ?? undefined) : undefined;
      submitted = next ?? submitted;
      sync(null);
      return prepared;
    },
  };

  function sync(input: DraftTitleInput | null) {
    const messageChanged = lastObserved?.message !== input?.message;
    lastObserved = input;
    const next =
      input &&
      input.message.length >= 12 &&
      !input.message.startsWith("/") &&
      !isThinTitleOpening(input.message)
        ? input
        : null;
    if (sameDraft(current, next)) {
      if (next && messageChanged && (pending || active || !title?.trim())) {
        clearTimeout(timer);
        readyAt = Date.now() + 1_000;
        if (active) {
          editedWhileActive = true;
        } else {
          pending = true;
        }
        schedule();
      }
      return;
    }
    clearTimeout(timer);
    current = next;
    title = null;
    pending = next !== null;
    readyAt = Date.now() + 1_000;
    schedule();
  }

  function schedule() {
    if (!pending || active) {
      return;
    }
    timer = setTimeout(() => void prepareSpeculativeTitle(), Math.max(0, readyAt - Date.now()));
  }

  async function prepareSpeculativeTitle() {
    const preparing = current;
    if (!preparing || !pending) {
      return;
    }
    pending = false;
    active = true;
    editedWhileActive = false;
    try {
      const result = await preparing.client.request<{ title: string | null }>(
        "sessions.title.prepare",
        {
          agentId: preparing.agentId,
          message: truncateUtf16Safe(preparing.message, TITLE_MESSAGE_LIMIT),
          ...(preparing.model ? { model: preparing.model } : {}),
        },
        { timeoutMs: 20_000 },
      );
      if (current === preparing) {
        title = result.title;
      }
    } catch {
    } finally {
      if (current === preparing && !title?.trim() && editedWhileActive) {
        pending = true;
      }
      active = false;
      schedule();
    }
  }

  function readInput(): DraftTitleInput | null {
    const { context, data, place, submission, dictating } = read();
    const snapshot = context?.gateway.snapshot;
    if (
      disposed ||
      isTarget(data) ||
      composing ||
      dictating ||
      submission.submitting ||
      submission.visibility === "incognito" ||
      submission.pendingPlacement.sessionKey ||
      !place.agentId ||
      !place.modelControl.accountSelectionReady() ||
      !canCallGatewayMethod(snapshot, "sessions.title.prepare", "operator.write") ||
      !snapshot?.client
    ) {
      return null;
    }
    const input = {
      client: snapshot.client,
      ownerKey: routeKey(data),
      agentId: place.agentId,
      message: submission.message.trim(),
      model: place.modelControl.modelForSubmission(),
    };
    return sameDraft(input, submitted) && input.message === submitted?.message ? null : input;
  }
}

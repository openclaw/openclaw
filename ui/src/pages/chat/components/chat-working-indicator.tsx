import { onSettled, Show, useContext } from "solid-js";
import type {
  ThemeBranding,
  ThemeMascot,
  ThemeWorkingIndicator,
} from "../../../../../packages/gateway-protocol/src/theme.ts";
import { ElapsedTime } from "../../../components/elapsed-time.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { WorkingPhrase } from "../../../components/working-phrase-solid.tsx";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerChatToolLabelsEnglish } from "../../../i18n/locales/en-chat-tool-labels.ts";
import type { ChatItem } from "../../../lib/chat/chat-types.ts";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { themeBrandingProjection } from "../../../lib/reactive/theme-branding.ts";
import type { ChatSubagentWait, HandoffSessionLinks } from "../chat-subagent-wait.ts";
import { ChatRetryStatus } from "./chat-retry-status.tsx";
import { TranscriptMessageElementsContext } from "./chat-transcript-message-elements.ts";
import { outputTokensLabel, WorkingBrandGlyph } from "./chat-working-indicator-branding.tsx";
import { selectWorkingClawSurprise } from "./chat-working-indicator-surprise.ts";

registerEnglishCatalog(registerChatSessionEnglish);
registerEnglishCatalog(registerChatToolLabelsEnglish);

type ReadingIndicator = Extract<ChatItem, { kind: "reading-indicator" }>;
type ChatWorkingIndicatorOptions = {
  bubbleMode?: boolean;
  bubbleActivityActive?: boolean;
  mascot?: ThemeMascot;
  workingIndicator?: ThemeWorkingIndicator;
  workingPhrases?: readonly string[];
  waitingApproval?: boolean;
  waitingSubagents?: ChatSubagentWait;
  sessionLinks?: HandoffSessionLinks;
  runningSubagents?: number;
  onOpenSubagents?: () => void;
  startupLabel?: string;
  retryAt?: number;
  outputTokens?: number | null;
  presentation?: "standalone" | "continuation";
};

type WorkingProps = { part: ReadingIndicator; options: ChatWorkingIndicatorOptions };

const CONTINUED_CLAW_WINDOW_MS = 400;
let clawRetiredAt = Number.NEGATIVE_INFINITY;

function RunningSubagents(props: { count: number; onOpen?: () => void }) {
  const label = () =>
    props.count === 1
      ? t("chat.subagentsRunningOne")
      : t("chat.subagentsRunning", { count: String(props.count) });
  return (
    <Show
      when={props.onOpen}
      fallback={<span class="chat-working-indicator__subagents">{label()}</span>}
    >
      <button
        class="chat-working-indicator__subagents"
        type="button"
        onClick={() => props.onOpen?.()}
      >
        {label()}
      </button>
    </Show>
  );
}

function WorkingStatus(props: WorkingProps & { branding: ThemeBranding }) {
  const messageElements = useContext(TranscriptMessageElementsContext);
  const continued = performance.now() - clawRetiredAt < CONTINUED_CLAW_WINDOW_MS;
  onSettled(() => () => {
    clawRetiredAt = performance.now();
  });
  const waitingApproval = () => props.options.waitingApproval === true;
  const waitingSubagents = () => Boolean(props.options.waitingSubagents);
  const working = () => !waitingApproval() && !waitingSubagents() && !props.options.startupLabel;
  const continuation = () => props.options.presentation === "continuation";
  const indicator = () =>
    props.options.workingIndicator ??
    (props.options.mascot !== undefined
      ? props.options.mascot === "none"
        ? "dots"
        : "claw"
      : props.branding.workingIndicator);
  const runningSubagents = () => props.options.runningSubagents ?? 0;
  const statusLabel = () =>
    waitingApproval()
      ? t("chat.waitingForApproval")
      : props.options.startupLabel || t("common.working");
  return (
    <div
      ref={elementRef<HTMLDivElement>(messageElements?.workingIndicator)}
      class={[
        "chat-working-indicator",
        {
          "chat-working-indicator--continued": continued,
          "chat-working-indicator--continuation": continuation(),
        },
      ]}
      role="status"
      aria-live="off"
    >
      <Show
        when={
          !props.options.bubbleMode &&
          !continuation() &&
          !waitingSubagents() &&
          indicator() !== "none"
        }
      >
        <div
          class={[
            "chat-bubble chat-reading-indicator",
            {
              "chat-reading-indicator--neutral": indicator() === "dots",
              "chat-reading-indicator--brand": indicator() === "brand",
            },
            indicator() === "claw"
              ? selectWorkingClawSurprise(props.part.key, { eligible: working() })
              : "",
          ]}
          aria-hidden="true"
        >
          <Show
            when={indicator() === "dots"}
            fallback={
              <Show when={indicator() === "brand"} fallback={<Icon name="workingClaw" />}>
                <WorkingBrandGlyph branding={props.branding} claw="lobster" />
              </Show>
            }
          >
            <span />
            <span />
            <span />
          </Show>
        </div>
      </Show>
      {}
      <Show when={!waitingApproval() && waitingSubagents() && props.options.waitingSubagents}>
        <span class="chat-working-indicator__status">{t("sessionsView.waitingForSubagents")}</span>
      </Show>
      <Show when={waitingApproval() || !waitingSubagents()}>
        <span class="chat-working-indicator__status">
          <span
            class={{
              "sr-only": working() && !continuation() && indicator() !== "none",
            }}
          >
            <Show
              when={!waitingApproval() && props.options.retryAt !== undefined}
              fallback={statusLabel()}
            >
              <ChatRetryStatus retryAt={props.options.retryAt ?? null} />
            </Show>
          </span>
          <Show
            when={props.options.outputTokens !== null && props.options.outputTokens !== undefined}
          >
            <Show when={!working() || continuation() || indicator() === "none"}>
              <span aria-hidden="true">·</span>
            </Show>
            <span class="chat-working-indicator__tokens">
              {outputTokensLabel(props.options.outputTokens!)}
            </span>
          </Show>
          <Show when={!waitingApproval()}>
            <Show when={props.options.startupLabel || props.options.outputTokens != null}>
              <span aria-hidden="true">·</span>
            </Show>
            <ElapsedTime
              class="chat-working-indicator__elapsed"
              startMs={props.options.waitingSubagents?.startedAt ?? props.part.startedAt}
            />
          </Show>
          <Show when={props.options.outputTokens == null && working() && !props.options.bubbleMode}>
            <WorkingPhrase
              aria-hidden="true"
              startMs={props.part.startedAt}
              seed={props.part.key}
              phrases={props.options.workingPhrases ?? props.branding.workingPhrases}
            />
          </Show>
          <Show when={runningSubagents() > 0}>
            <span aria-hidden="true">·</span>
            <RunningSubagents count={runningSubagents()} onOpen={props.options.onOpenSubagents} />
          </Show>
        </span>
      </Show>
    </div>
  );
}

export function ChatTranscriptStatus(props: {
  reason: "background-command" | "message" | "subagents";
  count?: number;
  onOpen?: () => void;
}) {
  const command = () => props.reason === "background-command";
  const subagents = () => props.reason === "subagents";
  function Status() {
    return (
      <div class="chat-working-indicator" role="status" aria-live="off">
        <span class="chat-working-indicator__status">
          <Show
            when={!subagents()}
            fallback={<RunningSubagents count={props.count ?? 0} onOpen={props.onOpen} />}
          >
            <Show when={command()} fallback={t("chat.waitingForMessage")}>
              <Icon name="terminal" class="chat-working-indicator__icon" />
              {t("sessionsView.waitingForBackgroundProcess")}
            </Show>
          </Show>
        </span>
      </div>
    );
  }
  return (
    <Show when={command() || subagents()} fallback={<Status />}>
      <div class="chat-group assistant chat-group--working">
        <div class="chat-group-messages">
          <Status />
        </div>
      </div>
    </Show>
  );
}

export function ChatWorkingIndicator(props: WorkingProps) {
  const branding = themeBrandingProjection;
  const attention = () => props.options.waitingApproval || props.options.retryAt !== undefined;
  return (
    <Show
      when={props.options.bubbleMode && !props.options.waitingSubagents?.sessions.length}
      fallback={<WorkingStatus {...props} branding={branding.read()} />}
    >
      <Show when={!props.options.bubbleActivityActive}>
        <details class="chat-bubble-activity chat-bubble-activity--working">
          <summary
            class="chat-bubble-activity__summary"
            aria-label={
              props.options.waitingApproval
                ? t("chat.waitingForApproval")
                : t("chat.view.workingDetails")
            }
          >
            <Show when={!attention()}>
              <span class="chat-bubble-dots chat-bubble-dots--working" aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
            </Show>
            <Show when={attention()}>
              <span class="chat-activity-group__label chat-activity-group__label--live">
                <Show
                  when={props.options.waitingApproval}
                  fallback={<ChatRetryStatus retryAt={props.options.retryAt ?? null} />}
                >
                  {t("chat.waitingForApproval")}
                </Show>
              </span>
            </Show>
          </summary>
          <div class="chat-bubble-activity__details">
            <WorkingStatus {...props} branding={branding.read()} />
          </div>
        </details>
      </Show>
    </Show>
  );
}

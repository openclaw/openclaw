import { createMemo, Show } from "solid-js";
import "./chat-attribution.css";
import { pathForRoute } from "../../../app-route-paths.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { SessionLink } from "../../../components/solid/session-link.tsx";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import type { MessageGroup } from "../../../lib/chat/chat-types.ts";
import type { ChatDisplayFacts } from "../../../lib/chat/row-display-facts.ts";
import { readSentTo } from "../../../lib/chat/sent-session-messages.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { isSubagentSessionKey, parseAgentSessionKey } from "../../../lib/sessions/session-key.ts";
import { ForwardedAvatar, type ForwardedAvatarOptions } from "../chat-avatar-view.tsx";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import { readAutomationRun } from "../chat-turn-boundary.ts";
import { createSentState } from "./chat-sent-state.ts";

registerChatMessageMetadataEnglish();

type ForwardedAttributionOptions = ForwardedAvatarOptions & {
  mainKey?: string;
  basePath?: string;
  updateCount?: number;
  sourceOnly?: boolean;
  displayFacts?: ChatDisplayFacts;
};

type ForwardedGroup = Pick<MessageGroup, "senderSession" | "recipientSession"> &
  Partial<Pick<MessageGroup, "messages">>;

function forwardedSource(group: ForwardedGroup, opts: ForwardedAttributionOptions) {
  const peer = group.recipientSession ?? group.senderSession;
  const sourceSessionKey = peer?.sessionKey;
  const sourceParsed = sourceSessionKey ? parseAgentSessionKey(sourceSessionKey) : null;
  const sourceCronRun = /^cron:([^:]+):run:([^:]+)$/u.exec(sourceParsed?.rest ?? "");
  const automation = readAutomationRun(group.messages?.[0]?.message);
  const cronJobId = automation?.jobId ?? sourceCronRun?.[1];
  const cronRunSessionId = automation?.runId ?? sourceCronRun?.[2];
  const sourceIsSubagent = isSubagentSessionKey(sourceSessionKey);
  const sourceIsOtherAgent =
    !sourceIsSubagent &&
    sourceParsed &&
    Boolean(opts.agentId) &&
    sourceParsed.agentId !== opts.agentId;
  const linkableSourceKey = sourceParsed ? sourceSessionKey : undefined;
  const sourceAgentDisplayName = sourceParsed
    ? opts.agents?.find((agent) => agent.id === sourceParsed.agentId)?.identity?.name?.trim() ||
      sourceParsed.agentId
    : undefined;
  const sourceIsMainSession = Boolean(
    sourceParsed && opts.mainKey && sourceParsed.rest === opts.mainKey,
  );
  const sourceLabel =
    peer?.label ??
    (cronJobId
      ? t("chat.messages.forwardedAutomation")
      : sourceIsMainSession
        ? sourceAgentDisplayName
        : undefined);
  const sourceAgentPrefix =
    !sourceIsMainSession && sourceIsOtherAgent ? sourceAgentDisplayName : undefined;
  return {
    sourceSessionKey,
    sourceParsed,
    cronJobId,
    cronRunSessionId,
    sourceIsOtherAgent,
    linkableSourceKey,
    sourceIsMainSession,
    sourceLabel,
    sourceAgentPrefix,
    display: sourceLabel
      ? undefined
      : opts.displayFacts?.forRow(persistedMessageEntryId(group.messages?.[0]?.message)),
  };
}

type ForwardedSource = ReturnType<typeof forwardedSource>;

function ForwardedLink(props: { source: ForwardedSource; basePath?: string }) {
  const initialLabel = createMemo(
    () => props.source.sourceLabel ?? props.source.linkableSourceKey ?? "",
  );
  return (
    <Show
      when={props.source.cronJobId && props.source.cronRunSessionId}
      fallback={
        <Show when={props.source.linkableSourceKey} keyed>
          {(_sessionKey) => (
            <SessionLink
              sessionKey={props.source.linkableSourceKey}
              label={initialLabel()}
              titled={Boolean(props.source.sourceLabel)}
              agent={Boolean(props.source.sourceIsOtherAgent && props.source.sourceIsMainSession)}
              display={props.source.display}
            />
          )}
        </Show>
      }
    >
      <a
        class="markdown-session-link markdown-session-link--titled markdown-session-link--automation"
        role="link"
        tabindex="0"
        href={`${pathForRoute("cron", props.basePath)}?${new URLSearchParams({ job: props.source.cronJobId!, run: props.source.cronRunSessionId! })}`}
        data-cron-run-link=""
      >
        <span class="session-link-icon" aria-hidden="true">
          <Icon name="clock" />
        </span>
        <span class="session-label" textContent={initialLabel()} />
      </a>
    </Show>
  );
}

export function ForwardedAttribution(props: {
  group: ForwardedGroup;
  options: ForwardedAttributionOptions;
}) {
  const source = createMemo(() => forwardedSource(props.group, props.options));
  const initialPlainLabel = createMemo(
    () => source().sourceLabel ?? source().sourceSessionKey ?? "",
  );
  const avatarAgentId = () =>
    source().sourceIsOtherAgent &&
    !props.options.sourceOnly &&
    props.options.updateCount === undefined
      ? source().sourceParsed?.agentId
      : undefined;
  const hasAvatar = () => {
    const agentId = avatarAgentId();
    return Boolean(
      agentId &&
      (agentId === props.options.agentId ||
        props.options.agents?.some((agent) => agent.id === agentId)),
    );
  };
  const sent = createMemo(() => readSentTo(props.group.messages?.[0]?.message));
  const sentState = createSentState(sent);
  const from = () =>
    sent()
      ? t(`chat.toolCards.sessionSend.${sentState.state()!}`)
      : props.group.recipientSession
        ? t("chat.messages.replyTo")
        : props.options.updateCount === undefined
          ? t("chat.messages.forwardedFrom")
          : t(
              props.options.updateCount === 1
                ? "chat.messages.interSessionUpdateFrom"
                : "chat.messages.interSessionUpdatesFrom",
              { count: String(props.options.updateCount) },
            );
  return (
    <span class="chat-reply-attribution chat-reply-attribution--forwarded">
      <span class="chat-reply-attribution__icon" aria-hidden="true">
        <Icon
          name={
            sent() ? "messageSquare" : props.group.recipientSession ? "cornerUpLeft" : "forward"
          }
        />
      </span>{" "}
      <Show
        when={source().linkableSourceKey}
        fallback={
          <Show
            when={source().sourceSessionKey}
            keyed
            fallback={
              <span>
                {props.options.updateCount === undefined
                  ? undefined
                  : t(
                      props.options.updateCount === 1
                        ? "chat.messages.interSessionUpdate"
                        : "chat.messages.interSessionUpdates",
                      { count: String(props.options.updateCount) },
                    )}
                {props.options.updateCount === undefined ? undefined : " · "}
                {props.group.senderSession?.agentId
                  ? t("chat.messages.forwardedFromAgent", {
                      agentId: props.group.senderSession.agentId,
                    })
                  : t("chat.messages.forwardedMessage")}
              </span>
            }
          >
            {(_sessionKey) => (
              <>
                <span>{from()}</span>{" "}
                <span class={{ "markdown-session-link--titled": Boolean(source().sourceLabel) }}>
                  <span class="session-label" textContent={initialPlainLabel()} />
                </span>
              </>
            )}
          </Show>
        }
      >
        <span title={sentState.state() === "failed" ? sent()?.error : undefined}>{from()}</span>{" "}
        <Show
          when={source().sourceIsOtherAgent}
          fallback={<ForwardedLink source={source()} basePath={props.options.basePath} />}
        >
          <span class="chat-reply-attribution__agent">
            <Show when={hasAvatar()}>
              <span class="chat-reply-attribution__agent-avatar" aria-hidden="true">
                <ForwardedAvatar agentId={avatarAgentId()} options={props.options} />
              </span>
            </Show>
            <Show
              when={source().sourceAgentPrefix}
              fallback={<ForwardedLink source={source()} basePath={props.options.basePath} />}
            >
              {(prefix) => <span>{prefix()}</span>}
            </Show>
          </span>
          <Show when={source().sourceAgentPrefix}>
            {" "}
            <span aria-hidden="true">·</span>{" "}
            <ForwardedLink source={source()} basePath={props.options.basePath} />
          </Show>
        </Show>
      </Show>
      <Show when={sentState.canResend()}>
        <button
          type="button"
          class="btn btn--xs btn--ghost"
          aria-label={t("chat.toolCards.sessionSend.sendAgainNamed", {
            name: initialPlainLabel(),
          })}
          onClick={() => void sentState.resend()}
        >
          {t("chat.toolCards.sessionSend.sendAgain")}
        </button>
      </Show>
    </span>
  );
}

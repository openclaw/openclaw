import { createMemo, createSignal, onSettled, Show, untrack } from "solid-js";
import { isDesktopPanelAvailable } from "../../../app/panel-availability.ts";
import type { QuestionDraft } from "../../../app/question-prompt.ts";
import {
  DESKTOP_PANEL_TOGGLE_EVENT,
  type DesktopPanelToggleDetail,
} from "../../../components/panel-toggle-contract.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { nextRadio } from "../../../components/solid/radio-navigation.ts";
import { SessionLink } from "../../../components/solid/session-link.tsx";
import { registerChatQuestionPanelEnglish } from "../../../i18n/locales/en-chat-question-panel.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { EXTERNAL_LINK_TARGET, buildExternalLinkRel } from "../../../lib/external-link.ts";
import { formatRelativeTimestamp } from "../../../lib/format.ts";
import { focusProgrammatically } from "../../../lib/programmatic-focus.ts";
import { projectGateway } from "../../../lib/reactive/application.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { createPendingFocus } from "../../../lib/reactive/pending-focus.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../../../lib/solid-bridge.ts";
import {
  initializeQuestionDrafts,
  questionDraftValues,
  questionPreservesWhitespace,
} from "./chat-question-answer-controls.ts";
import { QuestionFreeText, QuestionOptions } from "./chat-question-answer-controls.tsx";
import { QuestionMessage } from "./chat-question-message.tsx";
import { ChatQuestionResource } from "./chat-question-resource.tsx";
import type {
  QuestionPanelProps,
  QuestionPanelQuestion,
  QuestionPanelViewModel,
} from "./chat-question-types.ts";

registerEnglishCatalog(registerChatQuestionPanelEnglish);

registerEnglishCatalog(registerChatSessionEnglish);

type PanelBridgeProps = { props?: QuestionPanelProps };
export type ChatQuestionPanel = SolidBridgeElement<PanelBridgeProps>;

function QuestionPanelRequest(props: { panel: QuestionPanelProps }) {
  const context = useOptionalApplication();
  const gateway = context && projectGateway(context.gateway);
  const desktopAvailable = () => gateway && isDesktopPanelAvailable(gateway.read().snapshot);
  const initialModel = untrack(() => props.panel.model);
  initializeQuestionDrafts(initialModel.questions, initialModel.drafts);
  const [currentQuestionIndex, setCurrentQuestionIndex] = createSignal(0);
  const [uncontrolledCollapsed, setUncontrolledCollapsed] = createSignal(initialModel.collapsed);
  const [draftRevision, setDraftRevision] = createSignal(0);
  const [pendingKind, setPendingKind] = createSignal<"submit" | "skip" | null>(null);
  let resolving = false;
  let panel: HTMLElement | undefined;
  let header: HTMLElement | undefined;
  let heading: HTMLElement | undefined;
  let expandButton: HTMLButtonElement | undefined;
  let answerControl: HTMLInputElement | HTMLTextAreaElement | undefined;
  let hostsInput: HTMLInputElement | undefined;
  const options = new Set<HTMLButtonElement>();
  const optionAt = (index: number) =>
    Array.from(options).find(
      (option) => option.isConnected && Number(option.dataset.optionIndex) === index,
    );
  const model = () => props.panel.model;
  const collapsed = () =>
    props.panel.onCollapsedChange ? model().collapsed : uncontrolledCollapsed();
  const question = () => model().questions[currentQuestionIndex()];
  const draft = () => {
    draftRevision();
    return model().drafts.get(question()?.questionId ?? "");
  };
  const disabled = () =>
    pendingKind() !== null || model().disabled || (model().submitting ?? false);
  const answerValues = (value: QuestionPanelViewModel, item: QuestionPanelQuestion) =>
    questionDraftValues(value.drafts.get(item.questionId), item);
  const canAdvance = () => {
    draftRevision();
    const item = question();
    return item && (item.allowEmpty || answerValues(model(), item).length > 0);
  };
  const focusTarget = createMemo(() => [collapsed(), currentQuestionIndex()] as const, {
    equals: (previous, next) => previous[0] === next[0] && previous[1] === next[1],
  });
  createPendingFocus(focusTarget, {
    requested: ([isCollapsed], previous) =>
      !isCollapsed && (previous !== undefined || initialModel.autoFocus !== false),
    focus: () => panel && focusProgrammatically(panel, { preventScroll: true }),
  });
  const setCollapsed = (value: boolean) => {
    if (props.panel.onCollapsedChange) {
      props.panel.onCollapsedChange(value);
    } else {
      setUncontrolledCollapsed(value);
      if (value) {
        onSettled(
          () => expandButton && focusProgrammatically(expandButton, { preventScroll: true }),
        );
      }
    }
  };
  const updateDraft = (item: QuestionPanelQuestion, value: QuestionDraft) => {
    model().drafts.set(item.questionId, value);
    setDraftRevision((revision) => revision + 1);
    props.panel.onChange?.();
  };
  const moveQuestion = (step: -1 | 1) => {
    setCurrentQuestionIndex((index) => index + step);
    onSettled(() => {
      const prompt = heading?.isConnected ? heading : header;
      if (!prompt || !panel) {
        return;
      }
      const scrollOptions = {
        block:
          prompt.offsetHeight > Math.min(panel.clientHeight, window.innerHeight)
            ? "start"
            : "center",
        inline: "nearest",
        container: "nearest",
      } as const;
      prompt.scrollIntoView(scrollOptions);
    });
  };
  const toggleOption = (item: QuestionPanelQuestion, value: string, advance = true) => {
    const previous = model().drafts.get(item.questionId);
    const selected = new Set(item.multiSelect ? previous?.selected : []);
    if (item.multiSelect && selected.has(value)) {
      selected.delete(value);
    } else {
      selected.add(value);
    }
    updateDraft(item, { selected, freeText: item.multiSelect ? (previous?.freeText ?? "") : "" });
    if (advance && !item.multiSelect && currentQuestionIndex() < model().questions.length - 1) {
      moveQuestion(1);
    }
  };
  const setFreeText = (item: QuestionPanelQuestion, value: string) => {
    const previous = model().drafts.get(item.questionId);
    updateDraft(item, {
      selected:
        !item.multiSelect && (questionPreservesWhitespace(item) ? value : value.trim())
          ? new Set()
          : (previous?.selected ?? new Set()),
      freeText: value,
    });
  };
  const resolve = async (kind: "submit" | "skip") => {
    const value = model();
    if (value.disabled || value.submitting || resolving) {
      return;
    }
    let run: () => void | Promise<void>;
    if (kind === "submit") {
      const onSubmit = props.panel.onSubmit;
      if (
        !onSubmit ||
        !value.questions.every((item) => item.allowEmpty || answerValues(value, item).length > 0)
      ) {
        return;
      }
      const answers = Object.fromEntries(
        value.questions.map((item) => [item.questionId, answerValues(value, item)]),
      );
      run = () => onSubmit(answers);
    } else {
      const onSkip = props.panel.onSkip;
      if (!onSkip) {
        return;
      }
      run = onSkip;
    }
    resolving = true;
    // The callback owns its updates; a presentation action would hold queue
    // progress until the transport settles.
    setPendingKind(kind);
    try {
      await run();
    } catch {
    } finally {
      resolving = false;
      setPendingKind(null);
    }
  };
  const advanceOrSubmit = (item: QuestionPanelQuestion) => {
    if (!item.allowEmpty && answerValues(model(), item).length === 0) {
      return;
    }
    if (currentQuestionIndex() < model().questions.length - 1) {
      moveQuestion(1);
    } else {
      void resolve("submit");
    }
  };
  const handleKeyDown = (event: KeyboardEvent, item: QuestionPanelQuestion) => {
    if (disabled() || event.isComposing || event.keyCode === 229) {
      return;
    }
    if (
      (event.target instanceof Element && event.target.closest(".chat-question-message")) ||
      event.target instanceof HTMLAnchorElement ||
      (event.target instanceof HTMLInputElement && event.target.type === "file")
    ) {
      return;
    }
    if (
      event.repeat &&
      event.key === "Enter" &&
      (!(event.target instanceof HTMLTextAreaElement) || event.metaKey || event.ctrlKey)
    ) {
      event.preventDefault();
      return;
    }
    if (
      event.key === "Enter" &&
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      (event.target === event.currentTarget ||
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        (event.target instanceof HTMLButtonElement &&
          ["radio", "checkbox"].includes(event.target.getAttribute("role") ?? ""))) &&
      (item.allowEmpty || answerValues(model(), item).length > 0)
    ) {
      event.preventDefault();
      advanceOrSubmit(item);
      return;
    }
    if (
      event.target instanceof HTMLTextAreaElement ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey
    ) {
      return;
    }
    if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement)) {
      if (item.allowEmpty || answerValues(model(), item).length > 0) {
        event.preventDefault();
        advanceOrSubmit(item);
      }
      return;
    }
    if (event.target instanceof HTMLInputElement) {
      return;
    }
    if (
      event.target instanceof HTMLButtonElement &&
      event.target.getAttribute("role") === "radio"
    ) {
      const radios = item.options.flatMap((_, index) => optionAt(index) ?? []);
      const next = nextRadio(event, radios);
      const option = next && item.options[Number(next.dataset.optionIndex)];
      if (option) {
        event.preventDefault();
        toggleOption(item, option.value ?? option.label, false);
        next.focus();
        return;
      }
    }
    if (event.repeat) {
      return;
    }
    const index = Number(event.key) - 1;
    const option = optionAt(index);
    if (index >= 0 && index < 9 && option) {
      event.preventDefault();
      option.click();
      return;
    }
    if (
      item.options.length > 0 &&
      item.options.length < 9 &&
      !item.resource &&
      item.isOther &&
      index === item.options.length
    ) {
      event.preventDefault();
      [hostsInput, answerControl].find((element) => element?.isConnected)?.focus();
    }
  };
  const requestNavigation = () =>
    model().requestPosition && (
      <div class="chat-question-panel__request-nav">
        <button
          type="button"
          aria-label={t("common.previous")}
          onClick={() => props.panel.onPreviousRequest?.()}
        >
          <Icon name="chevronLeft" />
        </button>
        <span>
          {model().requestPosition!.current}/{model().requestPosition!.total}
        </span>
        <button
          type="button"
          aria-label={t("common.next")}
          onClick={() => props.panel.onNextRequest?.()}
        >
          <Icon name="chevronRight" />
        </button>
      </div>
    );
  const Action = (buttonProps: {
    name: "back" | "skip" | "advance";
    label: string;
    onClick: () => void;
    unavailable?: boolean;
  }) => (
    <button
      class={[
        "btn btn--sm",
        `chat-question-panel__${buttonProps.name}`,
        { primary: buttonProps.name === "advance" },
      ]}
      type="button"
      disabled={disabled() || buttonProps.unavailable}
      onClick={() => buttonProps.onClick()}
    >
      {buttonProps.label}
    </button>
  );
  const progress = () => `${currentQuestionIndex() + 1}/${model().questions.length}`;
  const skipLabel = () =>
    t(
      model().nonBlocking
        ? pendingKind() === "skip"
          ? "chat.asyncQuestions.dismissing"
          : "chat.asyncQuestions.dismiss"
        : pendingKind() === "skip"
          ? "chat.questions.skipping"
          : "chat.questions.skip",
    );
  const advanceLabel = () =>
    t(
      pendingKind() === "submit" || model().submitting
        ? "chat.questions.submitting"
        : currentQuestionIndex() === model().questions.length - 1
          ? "chat.questions.submit"
          : "chat.questions.next",
    );
  return (
    <Show when={question()}>
      {(item) => (
        <>
          {collapsed() ? (
            <section
              class="chat-question-panel chat-question-panel--collapsed"
              aria-label={model().title}
            >
              <button
                ref={(element) => (expandButton = element)}
                class="chat-question-panel__collapsed-button"
                type="button"
                onClick={() => setCollapsed(false)}
                aria-label={t("chat.questions.expand")}
                aria-expanded="false"
              >
                <span>
                  {!model().nonBlocking && (
                    <>
                      <strong>{model().title}</strong> ·{" "}
                    </>
                  )}
                  {model().collapsedLabel
                    ? `${model().collapsedLabel} · ${item().question}`
                    : item().header}
                </span>
                {!model().collapsedLabel && (
                  <span class="chat-question-panel__progress">{progress()}</span>
                )}
                <span class="chat-question-panel__chevron">
                  <Icon name="chevronDown" />
                </span>
              </button>
              {requestNavigation()}
            </section>
          ) : (
            <section
              class="chat-question-panel"
              ref={(element) => (panel = element)}
              role="group"
              aria-label={model().title}
              tabindex={0}
              data-chat-autotype-shortcuts="active"
              onKeyDown={(event) => handleKeyDown(event, item())}
            >
              <div class="chat-question-panel__header" ref={(element) => (header = element)}>
                <div
                  class={[
                    "chat-question-panel__topline",
                    { "chat-question-panel__topline--prompt": model().nonBlocking },
                  ]}
                >
                  {model().nonBlocking ? (
                    <QuestionMessage
                      class="chat-question-message chat-question-panel__prompt"
                      message={item().question}
                    />
                  ) : (
                    <div class="chat-question-panel__title">{model().title}</div>
                  )}
                  {requestNavigation()}
                  <span class="chat-question-panel__progress">{progress()}</span>
                  <button
                    class="chat-question-panel__collapse"
                    type="button"
                    onClick={() => setCollapsed(true)}
                    aria-label={t("chat.questions.collapse")}
                    aria-expanded="true"
                  >
                    <Icon name="chevronDown" />
                  </button>
                </div>
                {model().requestedBySession && (
                  <div class="chat-question-panel__source" role="note">
                    <span>{t("chat.questions.requestedBySession")}</span>
                    <SessionLink
                      sessionKey={model().sessionKey}
                      label={model().requestedBySession!}
                      titled
                      href={model().requestedBySessionHref}
                      onOpen={props.panel.onOpenSession}
                    />
                  </div>
                )}
              </div>
              <QuestionMessage message={model().message} />
              {!model().nonBlocking && item().question !== model().message && (
                <div class="chat-question-panel__heading" ref={(element) => (heading = element)}>
                  <QuestionMessage
                    class="chat-question-message chat-question-panel__prompt"
                    message={item().question}
                  />
                </div>
              )}
              {item().desktop && (
                <div class="chat-question-panel__external">
                  <button
                    class="btn btn--sm"
                    type="button"
                    disabled={disabled() || !desktopAvailable()}
                    onClick={() => {
                      const source = question()?.desktop?.source;
                      if (!source || disabled() || !desktopAvailable()) {
                        return;
                      }
                      const detail: DesktopPanelToggleDetail = {
                        open: true,
                        requestId: model().requestKey,
                        sessionKey: model().sessionKey,
                        environmentId:
                          source.kind === "host"
                            ? "gateway"
                            : source.kind === "node"
                              ? `node:${source.nodeId}`
                              : source.environmentId,
                      };
                      window.dispatchEvent(new CustomEvent(DESKTOP_PANEL_TOGGLE_EVENT, { detail }));
                      // Keep the child-targeted intent in the existing buffer
                      // until its requesting conversation mounts.
                      if (model().requestedBySession) {
                        props.panel.onOpenSession?.();
                      }
                    }}
                  >
                    <Icon name="monitor" /> {t("chat.questions.openDesktop")}
                  </button>
                  <span class="muted">
                    {t(
                      desktopAvailable() ? "chat.questions.desktopStepHint" : "desktop.unavailable",
                    )}
                  </span>
                </div>
              )}
              {item().url && (
                <div class="chat-question-panel__external">
                  <a
                    class="btn btn--sm"
                    href={item().url}
                    target={EXTERNAL_LINK_TARGET}
                    rel={buildExternalLinkRel()}
                  >
                    <Icon name="externalLink" /> {t("chat.questions.openLink")}
                  </a>
                  <span class="muted">{t("chat.questions.externalStepHint")}</span>
                </div>
              )}
              <QuestionOptions
                question={item()}
                selected={draft()?.selected ?? new Set()}
                disabled={disabled()}
                onSelect={(value) => toggleOption(item(), value)}
                optionRef={(element) => {
                  options.add(element);
                  return () => {
                    options.delete(element);
                  };
                }}
              />
              {item().secretStore && (
                <div class="chat-question-panel__store">
                  <div class="chat-question-panel__store-requester">
                    {t("chat.questions.storeRequestedBy", {
                      agent: model().agentId ?? t("common.unknown"),
                      session: model().sessionKey ?? t("common.unknown"),
                    })}
                  </div>
                  <div class="chat-question-panel__store-entry">
                    {t("chat.questions.storeEntry", {
                      name: item().secretStore!.name,
                      kind:
                        item().secretStore!.kind === "secret"
                          ? t("secretsStore.protectedSecret")
                          : t("secretsStore.agentReadable"),
                    })}
                  </div>
                  {item().secretStore!.reason && (
                    <div class="chat-question-panel__store-reason">
                      {item().secretStore!.reason}
                    </div>
                  )}
                  {item().secretStoreExisting && (
                    <div class="chat-question-panel__store-replacement">
                      {item().secretStoreExisting!.updatedBy
                        ? t("chat.questions.storeReplacementBy", {
                            name: item().secretStore!.name,
                            updated: formatRelativeTimestamp(
                              item().secretStoreExisting!.updatedAtMs,
                            ),
                            updatedBy: item().secretStoreExisting!.updatedBy!,
                          })
                        : t("chat.questions.storeReplacement", {
                            name: item().secretStore!.name,
                            updated: formatRelativeTimestamp(
                              item().secretStoreExisting!.updatedAtMs,
                            ),
                          })}
                    </div>
                  )}
                  {item().secretStore!.kind === "secret" &&
                    item().secretStoreExisting?.allowedHosts && (
                      <div class="chat-question-panel__store-hosts">
                        {t("chat.questions.storeReplacementHosts", {
                          hosts: item().secretStoreExisting!.allowedHosts!.length
                            ? item().secretStoreExisting!.allowedHosts!.join(", ")
                            : "none",
                        })}
                      </div>
                    )}
                  {item().secretStore!.kind === "secret" && (
                    <label class="chat-question-panel__store-hosts">
                      <span>{t("secretsStore.allowedHosts")}</span>
                      <input
                        ref={(element) => (hostsInput = element)}
                        class="chat-question-panel__other chat-question-panel__hosts"
                        type="text"
                        autocomplete="off"
                        placeholder={t("secretsStore.allowedHostsPlaceholder")}
                        value={
                          model().secretStoreAllowedHostsDraft ??
                          item().secretStore!.allowedHosts?.join(", ") ??
                          ""
                        }
                        disabled={disabled()}
                        onInput={(event) =>
                          props.panel.onSecretStoreAllowedHostsChange?.(event.currentTarget.value)
                        }
                      />
                    </label>
                  )}
                </div>
              )}
              <QuestionFreeText
                getTranscriptElement={props.panel.getTranscriptElement}
                question={item()}
                value={draft()?.freeText ?? ""}
                selected={Boolean(
                  questionPreservesWhitespace(item())
                    ? draft()?.freeText
                    : draft()?.freeText.trim(),
                )}
                disabled={disabled()}
                onInput={(value) => setFreeText(item(), value)}
                inputRef={(element) => (answerControl = element)}
              />
              {item().resource && (
                <ChatQuestionResource
                  question={item()}
                  requestId={model().requestKey}
                  sessionKey={model().sessionKey ?? ""}
                  agentId={model().agentId}
                  selected={draft()?.selected ?? new Set()}
                  disabled={disabled()}
                  onSelection={(values) =>
                    updateDraft(item(), { selected: new Set(values), freeText: "" })
                  }
                />
              )}
              <div class="chat-question-panel__footer">
                {model().notice && (
                  <span class="chat-question-panel__error" role="status">
                    {model().notice}
                  </span>
                )}
                {model().error && (
                  <span class="chat-question-panel__error" role="status">
                    {t("chat.questions.submitFailed", { error: model().error! })}
                    {props.panel.onDismissError && (
                      <button
                        type="button"
                        class="chat-question-panel__error-dismiss"
                        aria-label={t("chat.actions.dismissError")}
                        onClick={() => props.panel.onDismissError?.()}
                      >
                        <Icon name="x" />
                      </button>
                    )}
                  </span>
                )}
                {currentQuestionIndex() > 0 && (
                  <Action
                    name="back"
                    label={t("chat.questions.back")}
                    onClick={() => moveQuestion(-1)}
                  />
                )}
                {props.panel.onSkip && (
                  <Action name="skip" label={skipLabel()} onClick={() => void resolve("skip")} />
                )}
                {
                  <Action
                    name="advance"
                    label={advanceLabel()}
                    onClick={() => advanceOrSubmit(item())}
                    unavailable={!canAdvance() || !props.panel.onSubmit}
                  />
                }
              </div>
            </section>
          )}
        </>
      )}
    </Show>
  );
}

export const ChatQuestionPanel = defineSolidBridge<PanelBridgeProps>(
  "openclaw-chat-question-panel",
  (props) => {
    const request = createMemo(() => (props.props ? { key: props.props.model.requestKey } : null), {
      equals: (previous, next) => previous?.key === next?.key,
    });
    return (
      <Show when={request()} keyed>
        {(_request) => <QuestionPanelRequest panel={props.props!} />}
      </Show>
    );
  },
  { properties: { props: { default: undefined, attribute: false } } },
);

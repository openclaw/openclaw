import { Show, createMemo, createSignal, lazy } from "solid-js";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { formatCompactTokenCount } from "../../../lib/format.ts";
import { isMonitoredAuthProvider } from "../../../lib/model-auth.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import {
  getContextNoticeViewModel,
  type ContextNoticeProps,
} from "./chat-composer-context-model.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { createChatPickerOverlay } from "./chat-picker-overlay.ts";

registerEnglishCatalog(registerChatComposerEnglish);

export const ChatComposerContextPanel = lazy(() => import("./chat-composer-context-panel.tsx"), {
  export: "ComposerContextDetails",
});

const RING_RADIUS = 6.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function ContextNotice(props: ContextNoticeProps) {
  const model = createMemo(() =>
    getContextNoticeViewModel(
      props.session,
      props.session?.totalTokens === undefined && props.session?.totalTokensFresh === undefined
        ? props.contextUsage
        : undefined,
    ),
  );
  const providers = createMemo(() => {
    const currentProvider = props.session?.modelProvider?.trim().toLowerCase();
    return currentProvider
      ? (props.providerUsage?.modelAuthStatusResult?.providers ?? []).filter((provider) =>
          [provider.provider, provider.usage?.providerId].some(
            (id) => id?.trim().toLowerCase() === currentProvider,
          ),
        )
      : [];
  });
  const available = createMemo(() =>
    providers().filter((provider) => isMonitoredAuthProvider(provider) && provider.usage),
  );
  const summary = createMemo(() => {
    const context = model();
    return context
      ? t("chat.composer.contextUsage.summary", {
          used: `${context.approximate ? "~" : ""}${formatCompactTokenCount(context.used)}`,
          limit: formatCompactTokenCount(context.limit),
          pct: `${context.approximate ? "~" : ""}${context.pct}`,
        })
      : t("chat.usageRemaining");
  });
  const tooltip = () => {
    const context = model();
    return context
      ? t("chat.composer.contextUsage.percentUsed", {
          pct: `${context.approximate ? "~" : ""}${context.pct}`,
        })
      : summary();
  };
  const colors = () => {
    const context = model();
    return context ? { "--ctx-color": context.color, "--ctx-bg": context.bg } : undefined;
  };
  const dashOffset = () => RING_CIRCUMFERENCE * (1 - (model()?.pct ?? 0) / 100);
  return (
    <Show when={Boolean(model() || available().length)}>
      {(_visible) => {
        const [open, setOpen] = createSignal(false);
        const [visited, setVisited] = createSignal(false);
        const pickerRef = createChatPickerOverlay((details) => {
          setOpen(details.open);
          if (details.open) {
            setVisited(true);
          }
        });
        let details!: HTMLDetailsElement;
        const openContext = () => {
          details.open = false;
          pickerRef.onToggle();
          props.onOpenContext?.();
        };
        return (
          <div class="context-usage" style={colors()}>
            <details
              ref={(element) => {
                details = element;
                pickerRef.details(element);
              }}
              onClick={pickerRef.onClick}
              onToggle={pickerRef.onToggle}
            >
              <summary
                ref={pickerRef.trigger}
                class={["context-ring", { "context-ring--warning": model()?.warning }]}
                aria-label={summary()}
                title={tooltip()}
              >
                <svg
                  class="context-ring__dial"
                  viewBox="0 0 16 16"
                  width="16"
                  height="16"
                  aria-hidden="true"
                >
                  <circle class="context-ring__track" cx="8" cy="8" r={RING_RADIUS} />
                  <circle
                    class="context-ring__fill"
                    cx="8"
                    cy="8"
                    r={RING_RADIUS}
                    stroke-dasharray={RING_CIRCUMFERENCE.toFixed(2)}
                    stroke-dashoffset={dashOffset().toFixed(2)}
                  />
                </svg>
              </summary>
              <div
                ref={pickerRef.surface}
                class="oc-overlay chat-picker-overlay"
                data-anchored-overlay
                popover="manual"
              >
                <Show when={visited()}>
                  <section
                    class="context-usage__popover"
                    aria-label={t("chat.composer.contextUsage.title")}
                  >
                    <ChatLazyBoundary
                      fallback={
                        <p class="context-usage__stats" role="status">
                          {t("common.loading")}
                        </p>
                      }
                    >
                      <ChatComposerContextPanel
                        {...props}
                        model={model()}
                        providers={providers()}
                        available={available()}
                        open={open()}
                        onOpenContext={props.onOpenContext ? openContext : undefined}
                      />
                    </ChatLazyBoundary>
                  </section>
                </Show>
              </div>
            </details>
          </div>
        );
      }}
    </Show>
  );
}

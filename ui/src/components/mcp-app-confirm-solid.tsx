import { formatByteSize } from "@openclaw/normalization-core";
import { createMemo, createSignal, onSettled, Show } from "solid-js";
import { registerMcpAppEnglish } from "../i18n/locales/en-mcp-app.ts";
import { confirmationPages } from "../lib/mcp-app-confirm-text.ts";
import { t } from "../lib/reactive/i18n.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import type { McpAppConfirm } from "./mcp-app-confirm.ts";
import "../styles/mcp-app-confirm.css";

registerMcpAppEnglish();

export function McpAppConfirmation(props: { confirmation: McpAppConfirm }) {
  const projected = createMemo(() => projectOwner(props.confirmation, (owner) => owner.read()));
  const pending = () => projected().read();
  return (
    <Show when={pending()} keyed>
      {(decision) => {
        let strip: HTMLDivElement | undefined;
        onSettled(() => {
          if (strip?.isConnected && props.confirmation.read() === decision) {
            strip.focus({ preventScroll: true });
          }
        });
        const question = () =>
          t(decision.kind === "message" ? "mcpApp.confirmMessage" : "mcpApp.confirmFile");
        const pages = confirmationPages(
          decision.messageSummary ? decision.text : JSON.stringify(decision.text),
        );
        const summary = decision.messageSummary;
        const [expanded, setExpanded] = createSignal(!summary);
        const [page, setPage] = createSignal(0);
        let focusPage = false;
        function navigate(next: number) {
          if (next !== page()) {
            focusPage = true;
            setPage(next);
          }
        }
        return (
          <div
            class="mcp-app-confirm"
            role="alertdialog"
            aria-label={`${decision.title}: ${question()}`}
            tabindex="-1"
            ref={(element) => (strip = element)}
            onKeyDown={(event) => {
              if (event.key === "Escape" || event.key === "Enter") {
                event.stopPropagation();
                if (event.key === "Enter" && event.repeat) {
                  event.preventDefault();
                  return;
                }
                if (event.key === "Escape" || event.target === event.currentTarget) {
                  event.preventDefault();
                  props.confirmation.finish(event.key === "Enter");
                }
              }
            }}
          >
            <div class="mcp-app-confirm__copy">
              <div class="mcp-app-confirm__title" title={decision.title}>
                {decision.title}
              </div>
              <div>{question()}</div>
              <Show when={summary}>
                {(item) => (
                  <>
                    <div class="mcp-app-confirm__excerpt" dir="auto">
                      {item().excerpt}
                    </div>
                    <button
                      type="button"
                      class="mcp-app-confirm__review"
                      aria-expanded={expanded() ? "true" : "false"}
                      onClick={() => setExpanded(!expanded())}
                    >
                      <span aria-hidden="true">{expanded() ? "▾ " : "▸ "}</span>
                      {t("mcpApp.reviewContent")}
                      <Show when={item().count > 0}>
                        {" · "}
                        {t(item().count === 1 ? "mcpApp.oneAttachment" : "mcpApp.attachments", {
                          count: String(item().count),
                        })}
                        {" · "}
                        {formatByteSize(item().bytes, {
                          style: "legacy-binary",
                          maxUnit: "tera",
                          separator: " ",
                          fractionDigits: (value, unit) =>
                            unit === "byte" ? null : value < 10 ? 1 : 0,
                        })}
                      </Show>
                    </button>
                  </>
                )}
              </Show>
              <Show when={expanded()}>
                <Show when={pages.count > 1}>
                  <div class="mcp-app-confirm__pages">
                    <button
                      type="button"
                      disabled={page() === 0}
                      onClick={() => navigate(Math.max(0, page() - 1))}
                    >
                      {t("mcpApp.previousPage")}
                    </button>
                    <span aria-live="polite">
                      {t("mcpApp.previewPage", {
                        current: String(page() + 1),
                        total: String(pages.count),
                      })}
                    </span>
                    <button
                      type="button"
                      disabled={page() === pages.count - 1}
                      onClick={() => navigate(Math.min(pages.count - 1, page() + 1))}
                    >
                      {t("mcpApp.nextPage")}
                    </button>
                  </div>
                </Show>
                <Show when={page() + 1} keyed>
                  {(number) => {
                    let preview: HTMLDivElement | undefined;
                    if (focusPage) {
                      focusPage = false;
                      onSettled(() => {
                        if (preview?.isConnected && props.confirmation.read() === decision) {
                          preview.focus();
                        }
                      });
                    }
                    return (
                      <div
                        ref={(element) => (preview = element)}
                        class="mcp-app-confirm__preview"
                        tabindex="0"
                        dir="ltr"
                      >
                        {pages.read(number - 1)}
                      </div>
                    );
                  }}
                </Show>
              </Show>
            </div>
            <div class="mcp-app-confirm__actions">
              <button
                class="mcp-app-confirm__accept"
                type="button"
                onClick={() => props.confirmation.finish(true)}
              >
                {t(decision.kind === "message" ? "mcpApp.sendMessage" : "mcpApp.openFile")}
              </button>
              <button type="button" onClick={() => props.confirmation.finish(false)}>
                {t("mcpApp.cancel")}
              </button>
            </div>
          </div>
        );
      }}
    </Show>
  );
}

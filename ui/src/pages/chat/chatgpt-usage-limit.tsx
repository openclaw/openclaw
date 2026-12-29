import { action, createOptimistic, createSignal, Show } from "solid-js";
import { ModalDialog } from "../../components/modal-dialog.tsx";
import { IconButton } from "../../components/solid/icon-button.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { ProviderBrandIcon } from "../../components/solid/provider-icon.tsx";
import { registerChatSessionOptionalEnglish } from "../../i18n/locales/en-chat-session-optional.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import "./chatgpt-usage-limit.css";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";

registerEnglishCatalog(registerChatSessionOptionalEnglish);

export function ChatGPTUsageLimit(props: {
  open: boolean;
  onClose: () => void;
  kind: "business" | "consumer";
}) {
  const [copyState, setCopyState] = createSignal<"idle" | "copied" | "failed">("idle");
  const [copying, setCopying] = createOptimistic(false);
  const body = () =>
    t(props.kind === "business" ? "chat.usageLimit.businessBody" : "chat.usageLimit.consumerBody");
  const copy = action(function* () {
    setCopying(true);
    const copied: boolean = yield copyToClipboard(t("chat.usageLimit.request"));
    setCopyState(copied ? "copied" : "failed");
  });
  return (
    <ModalDialog
      class="chatgpt-usage-limit-modal"
      open={props.open}
      label={t("chat.usageLimit.title")}
      description={body()}
      onOpenChange={(value) => {
        if (!value && props.open) {
          props.onClose();
        }
      }}
    >
      <div class="chatgpt-usage-limit">
        <IconButton
          class="chatgpt-usage-limit__close"
          icon="x"
          label={t("common.close")}
          tooltip={false}
          onClick={() => props.onClose()}
        />
        <ProviderBrandIcon provider="openai" class="chatgpt-usage-limit__logo" />
        <h2>{t("chat.usageLimit.title")}</h2>
        <p>{body()}</p>
        <Show when={!copying() && copyState() === "copied"}>
          <p role="status">{t("chat.usageLimit.copied")}</p>
        </Show>
        <Show when={!copying() && copyState() === "failed"}>
          <p role="alert">{t("chat.usageLimit.copyFailed")}</p>
          <blockquote>{t("chat.usageLimit.request")}</blockquote>
        </Show>
        <openclaw-modal-actions>
          <Show
            when={props.kind === "business"}
            fallback={
              <a
                class="btn primary chatgpt-usage-limit__action"
                href="https://chatgpt.com/settings/usage"
                target="_blank"
                rel="noreferrer"
              >
                {t("chat.usageLimit.manage")}
                <Icon name="externalLink" />
              </a>
            }
          >
            <button
              class="btn primary chatgpt-usage-limit__action"
              type="button"
              disabled={copying()}
              onClick={() => void copy()}
            >
              {t("chat.usageLimit.copy")}
            </button>
          </Show>
        </openclaw-modal-actions>
      </div>
    </ModalDialog>
  );
}

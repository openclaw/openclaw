import "../../styles/connection-surfaces.css";
import { gatewayOriginScope } from "@openclaw/gateway-client/browser";
import { children, Errored, isPending, lazy, Loading, Show } from "solid-js";
import { registerConnectionRecoveryEnglish } from "../../i18n/locales/en-connection-recovery.ts";
import { formatGatewayHost } from "../../lib/gateway-host.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { IconButton } from "./icon-button.tsx";
import { StaleChunkLazyError } from "./lazy-view-error.tsx";
import { LoadingState } from "./loading-state.tsx";

registerEnglishCatalog(registerConnectionRecoveryEnglish);

const ModalDialog = lazy(() => import("../modal-dialog.tsx"), { export: "ModalDialog" });

type ConfirmationProps = {
  pendingGatewayUrl: string | null;
  currentGatewayUrl: string;
  linkCarriesToken: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

function renderConfirmation(props: () => ConfirmationProps) {
  const title = () => t("connection.switchGateway.title");
  const summary = () => t("connection.switchGateway.summary");
  const notes = () =>
    [
      t("connection.switchGateway.note", {
        host: formatGatewayHost(props().pendingGatewayUrl ?? ""),
      }),
      props().linkCarriesToken ? t("connection.switchGateway.noteToken") : null,
      props().currentGatewayUrl.trim() &&
      gatewayOriginScope(props().currentGatewayUrl) !==
        gatewayOriginScope(props().pendingGatewayUrl ?? "")
        ? t("connection.switchGateway.noteScoped", {
            host: formatGatewayHost(props().currentGatewayUrl),
          })
        : null,
    ]
      .filter(Boolean)
      .join(" ");
  const content = children(() => (
    <ModalDialog label={title()} description={summary()} onModal-cancel={() => props().onCancel()}>
      <div class="oc-dialog gateway-switch">
        <div class="oc-dialog__header">
          <h2 class="oc-dialog__title">{title()}</h2>
          <IconButton
            size={28}
            class="oc-dialog__close"
            icon="x"
            label={t("common.close")}
            tooltip={false}
            onClick={() => props().onCancel()}
          />
          <div class="oc-dialog__description">
            <p>{summary()}</p>
          </div>
        </div>
        <div class="oc-dialog__body">
          <div class="gateway-switch__hosts">
            <div class="gateway-switch__host">
              <span class="gateway-switch__label">{t("connection.switchGateway.current")}</span>
              <code translate="no">{props().currentGatewayUrl.trim() || t("common.na")}</code>
            </div>
            <div class="gateway-switch__host gateway-switch__host--next">
              <span class="gateway-switch__label">{t("connection.switchGateway.next")}</span>
              <code translate="no">{props().pendingGatewayUrl}</code>
            </div>
          </div>
          <p class="gateway-switch__note">{notes()}</p>
        </div>
        <openclaw-modal-actions class="oc-dialog__footer gateway-switch__actions">
          <button type="button" class="btn" onClick={() => props().onCancel()}>
            {t("connection.switchGateway.cancel")}
          </button>
          <button type="button" class="btn primary" onClick={() => props().onConfirm()}>
            {t("connection.switchGateway.confirm", {
              host: formatGatewayHost(props().pendingGatewayUrl ?? ""),
            })}
          </button>
        </openclaw-modal-actions>
      </div>
    </ModalDialog>
  ));
  return (
    <Errored
      fallback={(error, reset) => (
        <StaleChunkLazyError
          error={error()}
          reset={reset}
          cancelOnDispose
          resetOnReloadFailure
          trackRetrying
          isPending={() => isPending(content)}
          pendingFallback={<LoadingState />}
          subtitle={title()}
          actionLabel={t("common.retry")}
          onClose={() => props().onCancel()}
        />
      )}
    >
      <Loading fallback={<LoadingState />}>{content()}</Loading>
    </Errored>
  );
}

export function GatewayUrlConfirmation(input: { props?: ConfirmationProps }) {
  return (
    <openclaw-gateway-url-confirmation style="display: contents">
      <Show when={input.props?.pendingGatewayUrl ? input.props : undefined}>
        {(confirmation) => renderConfirmation(confirmation)}
      </Show>
    </openclaw-gateway-url-confirmation>
  );
}

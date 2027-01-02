import { createSignal, Errored, lazy, Loading, onSettled, Show } from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { IconButton } from "../../components/solid/icon-button.tsx";
import { registerModelSetupEnglish } from "../../i18n/locales/en-model-setup.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { ModelDialog } from "../model-setup/model-dialog.tsx";
import type { ModelSetupViewProps } from "../model-setup/view-types.ts";

registerEnglishCatalog(registerModelSetupEnglish);

type DiscoveryOwner = {
  client: GatewayBrowserClient | null;
  agentId: string | null;
};
type DiscoveryOptions = {
  canOpen: () => boolean;
  getOwner: () => DiscoveryOwner;
  onClose: () => void;
  onError: (error: unknown, phase: "loading" | "setup") => void;
};

export function createModelProviderDiscovery(options: DiscoveryOptions) {
  const [opened, setOpened] = createSignal<DiscoveryOwner | null>(null);
  const [setup, setSetup] = createSignal<(() => ModelSetupViewProps) | undefined>();
  let owner: DiscoveryOwner | null = null;
  let loading = false;

  function reset() {
    owner = null;
    loading = false;
    setSetup(undefined);
    setOpened(null);
  }

  function synchronize() {
    const { agentId } = options.getOwner();
    if (owner && agentId !== null && agentId !== owner.agentId) {
      reset();
    }
  }
  onSettled(() => () => {
    owner = null;
    loading = false;
  });

  function cancelLoading() {
    if (loading) {
      reset();
    }
  }

  function open(preloaded = false) {
    if (!options.canOpen() || owner) {
      return;
    }
    const nextOwner = options.getOwner();
    if (!nextOwner.client) {
      return;
    }
    owner = nextOwner;
    loading = !preloaded;
    setOpened(nextOwner);
  }

  function render(
    getData: () => {
      agentLabel: string;
      credentialChoices: readonly string[];
      firstRun?: boolean;
      browseOnly?: boolean;
    },
    renderCatalog?: (
      setup: () => ModelSetupViewProps | undefined,
      retrySetup: () => (() => void) | undefined,
    ) => import("@solidjs/web").JSX.Element,
  ) {
    const close = (refresh = false) => {
      reset();
      if (refresh) {
        options.onClose();
      }
    };
    return (
      <Show when={opened()} keyed>
        {(target) => {
          const { browseOnly: openedForBrowsing, firstRun } = getData();
          if (openedForBrowsing) {
            loading = false;
          }
          const [retrySetup, setRetrySetup] = createSignal<(() => void) | undefined>();
          const ModelSetup = lazy(async () => {
            const setupPage = await import("../model-setup/model-setup-page.tsx");
            if (owner === target) {
              loading = false;
            }
            return { default: firstRun ? setupPage.FirstRunModelSetup : setupPage.ModelSetupPage };
          });
          return (
            <>
              {renderCatalog?.(() => setup()?.(), retrySetup)}
              <Show when={!openedForBrowsing || !getData().browseOnly}>
                <Errored
                  fallback={(error, retry) => {
                    onSettled(() => {
                      if (owner === target) {
                        const phase = loading ? "loading" : "setup";
                        if (!renderCatalog) {
                          reset();
                        } else {
                          setRetrySetup(() => retry);
                        }
                        options.onError(error(), phase);
                      }
                      return () => setRetrySetup(undefined);
                    });
                    return undefined;
                  }}
                >
                  <Loading
                    fallback={
                      renderCatalog ? (
                        <p role="status">{t("common.loading")}</p>
                      ) : (
                        <ModelDialog
                          label={t("modelSetup.discovery.title")}
                          onCancel={() => close()}
                        >
                          <div class="oc-dialog model-setup-wizard">
                            <div class="oc-dialog__header">
                              <h2 class="oc-dialog__title">{t("modelSetup.discovery.title")}</h2>
                              <IconButton
                                size={28}
                                class="oc-dialog__close"
                                icon="x"
                                label={t("common.cancel")}
                                tooltip={false}
                                onClick={() => close()}
                              />
                            </div>
                            <div class="oc-dialog__body model-setup-wizard__body" role="status">
                              {t("common.loading")}
                            </div>
                          </div>
                        </ModelDialog>
                      )
                    }
                  >
                    <ModelSetup
                      routeData={{ firstRun: firstRun === true }}
                      onSetup={
                        renderCatalog
                          ? (view) => {
                              setSetup(() => view);
                              return () => {
                                if (owner === target) {
                                  setSetup(undefined);
                                }
                              };
                            }
                          : undefined
                      }
                      credentialChoices={getData().credentialChoices}
                      agentLabel={getData().agentLabel}
                      onClose={() => close(true)}
                    />
                  </Loading>
                </Errored>
              </Show>
            </>
          );
        }}
      </Show>
    );
  }

  return {
    get busy() {
      return opened() !== null;
    },
    get setup() {
      return setup()?.();
    },
    close: () => {
      reset();
      options.onClose();
    },
    cancelLoading,
    reset,
    synchronize,
    open,
    render,
  };
}

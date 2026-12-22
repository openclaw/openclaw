import {
  createDeferred,
  createMemo,
  Errored,
  isPending,
  Loading,
  onCleanup,
  onSettled,
  refresh,
  Show,
} from "solid-js";
import { pathForPluginCatalogEntry } from "../app-route-paths.ts";
import { hasOperatorAdminAccess } from "../app/operator-access.ts";
import { formatUiError } from "../lib/format-error.ts";
import {
  pluginDependencyOperations,
  mergePluginDependencies,
  type PluginDependency,
} from "../lib/plugins/dependencies.ts";
import {
  readPluginDependencyRoots,
  type PluginInstallationReference,
} from "../lib/plugins/dependency-roots.ts";
import { projectGateway } from "../lib/reactive/application.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { t } from "../lib/reactive/i18n.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { installDependencyPlugin } from "../pages/plugins/dependency-install.ts";
import { DependencyInstallCard, presentPluginDependencies } from "./dependency-install-card.tsx";
import { InlineAlert } from "./solid/inline-alert.tsx";

export function PluginDependencyGroup(props: {
  references: readonly PluginInstallationReference[];
  name: string;
  identity?: string;
  packageName?: string;
  kind?: "plugin" | "skill";
  installed?: boolean;
  group?: boolean;
  agentId?: string;
  sessionKey?: string;
  additionalRows?: readonly PluginDependency[];
  disabled?: boolean;
  onComplete?: () => void;
  onInstallOnly?: () => void;
}) {
  const context = useApplication();
  const gateway = projectGateway(context.gateway);
  const operations = pluginDependencyOperations(context.gateway);
  const progress = projectOwner(operations, (owner) => owner.progress);
  let active = true;
  onSettled(() => () => {
    active = false;
  });
  const source = createMemo(
    () => ({
      references: props.references,
      additionalRows: props.additionalRows,
      agentId: props.agentId,
      sessionKey: props.sessionKey,
      client: gateway.read().snapshot.client,
      connected: gateway.read().snapshot.phase === "connected",
      generation: gateway.read().snapshot.pluginCapabilities?.generation,
    }),
    {
      equals: (a, b) =>
        a.client === b.client &&
        a.connected === b.connected &&
        a.generation === b.generation &&
        a.agentId === b.agentId &&
        a.sessionKey === b.sessionKey &&
        JSON.stringify([a.references, a.additionalRows]) ===
          JSON.stringify([b.references, b.additionalRows]),
    },
  );
  const key = () =>
    JSON.stringify([
      source().agentId,
      source().sessionKey,
      source().references,
      props.identity ?? null,
    ]);
  const currentProgress = () => progress.read().get(key());
  const readPlan = createMemo(async () => {
    const current = source();
    if (!current.connected || !current.client) {
      throw new Error(t("chat.clawhub.statusUnavailable"));
    }
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    const rows = await readPluginDependencyRoots(
      current.client,
      current.references,
      controller.signal,
    );
    return {
      ...current,
      client: current.client,
      rows: mergePluginDependencies([...rows, ...(current.additionalRows ?? [])]),
    };
  });
  const plan = createDeferred(() => readPlan());
  const run = async () => {
    const current = readPlan();
    const currentKey = key();
    const origin = { agentId: current.agentId, sessionKey: current.sessionKey };
    await operations.run(currentKey, current.rows, current.agentId, (dependency) =>
      installDependencyPlugin(context, current.client, dependency, origin),
    );
    if (active) {
      props.onComplete?.();
      void refresh(readPlan);
    }
  };
  return (
    <Errored
      fallback={(error, reset) => (
        <InlineAlert
          tone="danger"
          action={
            <div class="row">
              <button
                type="button"
                class="btn"
                onClick={() => {
                  reset();
                  void refresh(readPlan);
                }}
              >
                {t("common.retry")}
              </button>
              <Show when={props.onInstallOnly}>
                <button
                  type="button"
                  class="btn"
                  disabled={
                    props.disabled ||
                    currentProgress()?.running ||
                    !hasOperatorAdminAccess(gateway.read().snapshot.hello?.auth ?? null)
                  }
                  onClick={() => props.onInstallOnly?.()}
                >
                  {t("chat.clawhub.installPluginOnly")}
                </button>
              </Show>
            </div>
          }
        >
          {formatUiError(error())}
        </InlineAlert>
      )}
    >
      <Loading
        fallback={
          <section class="card dependency-install-card" role="status">
            <span class="btn__spinner" aria-hidden="true" />{" "}
            {t("chat.clawhub.checkingDependencies")}
          </section>
        }
      >
        <DependencyInstallCard
          name={props.name}
          packageName={props.packageName ?? ""}
          kind={props.kind}
          installed={props.installed}
          group={props.group}
          rows={presentPluginDependencies(plan().rows, currentProgress(), (catalogId) =>
            context.navigate("plugins", {
              pathname: pathForPluginCatalogEntry(catalogId, context.basePath),
              search: "",
            }),
          )}
          busy={currentProgress()?.running === true}
          checking={isPending(() => readPlan())}
          disabled={
            props.disabled || !hasOperatorAdminAccess(gateway.read().snapshot.hello?.auth ?? null)
          }
          error={currentProgress()?.error}
          warnings={currentProgress()?.warnings}
          onInstall={() => void run()}
          onInstallOnly={props.onInstallOnly}
        />
      </Loading>
    </Errored>
  );
}

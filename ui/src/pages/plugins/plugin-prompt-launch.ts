import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { ApplicationContext } from "../../app/context.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { GatewayPageBinding } from "../../lib/gateway-page-binding.ts";
import { inspectPlugin } from "../../lib/plugins/capability-consent-error.ts";
import {
  loadPluginDiscoveryDetail,
  type PluginCatalogItem,
  type PluginDiscoveryDetailResult,
  type PluginMutationResult,
  type PluginsInspectResult,
} from "../../lib/plugins/index.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { readSessionMethodAccess } from "../../lib/session-method-access.ts";
import { resolveSessionNavigationAgentId } from "../../lib/sessions/route-navigation.ts";
import { openPluginPromptChat } from "./plugin-prompt-chat.ts";
import { pluginRowKey, type PluginRowMessage } from "./plugin-row-message.tsx";
import type { createPluginsConsent } from "./plugins-consent.ts";
import {
  installRequestForDiscoveryDetail,
  type createPluginsPageState,
} from "./plugins-page-model.ts";

export function createPluginPromptLaunch(host: {
  context: ApplicationContext;
  gateway: () => GatewayPageBinding;
  state: ReturnType<typeof createPluginsPageState>;
  consent: () => Pick<
    ReturnType<typeof createPluginsConsent>,
    "read" | "install" | "retryInstall" | "mutateInstalledPlugin"
  >;
  isActive: () => boolean;
  pathname: () => string | undefined;
  accessBlockedReason: (mutationAllowed?: boolean) => string | null;
  setMessage: (key: string, message: PluginRowMessage | null) => void;
  setPageNotice: (message: PluginRowMessage | null) => void;
  publish: () => void;
}) {
  let resolving: AbortController | null = null;
  let lookupNotice: PluginRowMessage | null = null;
  const clearLookupNotice = () => {
    if (lookupNotice && host.state.pageNotice === lookupNotice) {
      host.setPageNotice(null);
    }
    lookupNotice = null;
  };
  let pending: {
    prompt: string;
    rowKey: string;
    isCurrent: () => boolean;
    opening: boolean;
    linked: boolean;
    confirmation: AbortController | null;
  } | null = null;
  const isClawHubBundle = (
    catalog: PluginDiscoveryDetailResult | null | undefined,
    installed?: PluginCatalogItem,
  ) => catalog?.plugin.catalog.family === "bundle-plugin" && Boolean(installed?.clawhubPackage);
  const matchesInstalledRelease = (
    catalog: PluginDiscoveryDetailResult,
    installed: PluginCatalogItem,
  ) =>
    installed.clawhubPackage === catalog.detail.packageName &&
    Boolean(installed.version) &&
    installed.version === catalog.detail.selectedRelease?.version;
  const installedPrompts = (
    installed: PluginCatalogItem,
    inspection = host.state.detail?.inspection,
  ) =>
    installed.recommendedPrompts ??
    (inspection?.plugin.id === installed.id && inspection.plugin.version === installed.version
      ? inspection.overview?.recommendedPrompts
      : undefined);
  const findInstalled = (
    catalog: PluginDiscoveryDetailResult | null | undefined,
    pluginId = catalog?.plugin.local.installed ? catalog.plugin.local.pluginId : undefined,
  ) => {
    const plugins = host.state.result?.plugins;
    const exact = pluginId && plugins?.find((plugin) => plugin.installed && plugin.id === pluginId);
    return (
      exact ||
      (catalog
        ? plugins?.find((plugin) => plugin.installed && plugin.catalogId === catalog.plugin.id)
        : undefined)
    );
  };
  const selected = () => {
    const catalog = host.state.detail?.catalog ?? host.state.catalogDetail?.result;
    const installed = findInstalled(catalog, host.state.detail?.pluginId);
    const prompts = installed
      ? (installedPrompts(installed) ??
        (isClawHubBundle(catalog, installed) ? undefined : catalog?.detail.recommendedPrompts))
      : host.state.result && !host.state.detail && !catalog?.plugin.local.installed
        ? catalog?.detail.recommendedPrompts
        : undefined;
    return { catalog, installed, prompts };
  };
  const blockedReasonFor = (installed?: PluginCatalogItem): string | null => {
    const access = readSessionMethodAccess(host.context.gateway.snapshot, {
      method: "sessions.create",
      params: { agentId: resolveSessionNavigationAgentId(host.context) },
      sessionScope: true,
    });
    if (!access.allowed) {
      return access.reason;
    }
    return installed?.enabled || installed?.state === "needs-setup"
      ? null
      : host.accessBlockedReason(host.state.result?.mutationAllowed);
  };
  const onMessage = (key: string, message: PluginRowMessage | null) => {
    if (message?.kind === "error" && pending?.rowKey === key) {
      pending = null;
    }
  };
  const setMessage = (key: string, message: PluginRowMessage | null) => {
    onMessage(key, message);
    host.setMessage(key, message);
  };
  const complete = async (result: Pick<PluginMutationResult, "plugin">, rowKey: string) => {
    const intent = pending;
    if (
      !intent ||
      intent.rowKey !== rowKey ||
      intent.opening ||
      !intent.isCurrent() ||
      !result.plugin.installed
    ) {
      return;
    }
    intent.opening = true;
    host.publish();
    try {
      await openPluginPromptChat(
        host.context,
        result.plugin.id,
        intent.prompt,
        intent.isCurrent,
        intent.linked,
      );
    } catch (error) {
      if (intent.isCurrent()) {
        setMessage(pluginRowKey(result.plugin.id), { kind: "error", text: formatUiError(error) });
      }
    } finally {
      if (pending === intent) {
        pending = null;
        host.publish();
      }
    }
  };
  const select = async (
    prompt: string,
    target: { installed?: PluginCatalogItem; catalog?: PluginDiscoveryDetailResult | null },
    linked = false,
  ) => {
    const scope = host.gateway().capture();
    if (!scope || pending || resolving) {
      return;
    }
    const { installed, catalog } = target;
    const name = installed?.name ?? catalog?.plugin.catalog.name;
    if (!name) {
      return;
    }
    const rowKey = installed ? pluginRowKey(installed.id) : `install:${catalog?.plugin.id}`;
    const blockedReason = () => blockedReasonFor(installed);
    const blocked = blockedReason();
    if (blocked) {
      if (linked) {
        setMessage(rowKey, { kind: "error", text: blocked });
      }
      return;
    }
    const pathname = host.pathname();
    const agentIntent = host.context.agentSelection.intentRevision;
    const confirmation =
      !installed || (!installed.enabled && installed.state !== "needs-setup")
        ? new AbortController()
        : null;
    const intent = {
      prompt,
      rowKey,
      isCurrent: (): boolean =>
        pending === intent &&
        host.isActive() &&
        host.gateway().isCurrent(scope) &&
        host.pathname() === pathname &&
        host.context.router.getState().location.pathname === pathname &&
        host.context.agentSelection.intentRevision === agentIntent,
      opening: false,
      linked,
      confirmation,
    };
    pending = intent;
    host.publish();
    const consent = host.consent();
    if (confirmation) {
      const confirmed = await showConfirmDialog({
        title: t(
          installed
            ? "pluginsPage.recommendedPrompts.enableTitle"
            : "pluginsPage.recommendedPrompts.installTitle",
          {
            name,
          },
        ),
        message: t("pluginsPage.recommendedPrompts.activationWarning"),
        confirmLabel: t(
          installed
            ? "pluginsPage.recommendedPrompts.enableContinue"
            : "pluginsPage.recommendedPrompts.installContinue",
        ),
        signal: confirmation.signal,
        canConfirm: () => intent.isCurrent() && !blockedReason(),
      }).catch((error: unknown) => {
        if (intent.isCurrent()) {
          setMessage(rowKey, { kind: "error", text: formatUiError(error) });
        }
        return false;
      });
      if (!confirmed || !intent.isCurrent() || blockedReason()) {
        if (pending === intent) {
          pending = null;
          host.publish();
        }
        return;
      }
      intent.confirmation = null;
    }
    if (installed && (installed.enabled || installed.state === "needs-setup")) {
      await complete({ plugin: installed }, rowKey);
    } else if (installed) {
      await consent.mutateInstalledPlugin(installed.id, "enable", rowKey);
    } else {
      const request = catalog && installRequestForDiscoveryDetail(catalog);
      if (request && consent.read().installProgress.get(rowKey)?.retry?.kind === "install") {
        await consent.retryInstall(rowKey);
      } else if (request) {
        await consent.install(request, rowKey);
      } else {
        setMessage(rowKey, { kind: "error", text: t("pluginsPage.installAvailabilityChanged") });
      }
    }
    if (
      pending === intent &&
      !consent.read().consent &&
      !host.state.messages[rowKey]?.installPolicyWarning
    ) {
      pending = null;
      host.publish();
    }
  };
  return {
    get prompts() {
      return selected().prompts;
    },
    blockedReason() {
      const { installed, prompts } = selected();
      return prompts?.length ? blockedReasonFor(installed) : null;
    },
    complete,
    onMessage,
    get pending() {
      return pending !== null || resolving !== null;
    },
    reset(this: void) {
      resolving?.abort();
      resolving = null;
      pending?.confirmation?.abort();
      pending = null;
      clearLookupNotice();
    },
    async select(prompt: string) {
      const target = selected();
      if (target.prompts?.includes(prompt)) {
        await select(prompt, target);
      }
    },
    async consumePublishedLink(
      location: { pathname: string; search: string; hash: string } | undefined,
      catalogId: string | null,
    ) {
      const scope = host.gateway().capture();
      const current = host.context.router.getState().location;
      if (
        !scope ||
        !location ||
        current.pathname !== location.pathname ||
        current.search !== location.search
      ) {
        return;
      }
      const params = new URLSearchParams(location.search);
      const examples = params.getAll("tryPrompt");
      const [example] = examples;
      if (example === undefined) {
        return;
      }
      const { pathname } = location;
      if (
        !host.state.result ||
        !catalogId?.startsWith("ch_") ||
        examples.length !== 1 ||
        !/^[0-9a-f]{64}$/.test(example) ||
        (pending && !pending.confirmation)
      ) {
        return;
      }
      pending?.confirmation?.abort();
      pending = null;
      resolving?.abort();
      const controller = new AbortController();
      const agentIntent = host.context.agentSelection.intentRevision;
      const isCurrent = () =>
        !controller.signal.aborted &&
        host.isActive() &&
        host.gateway().isCurrent(scope) &&
        host.context.router.getState().location.pathname === pathname &&
        host.context.router.getState().location.search === location.search &&
        host.context.agentSelection.intentRevision === agentIntent;
      const reportLookupFailure = () => {
        if (isCurrent()) {
          lookupNotice = { kind: "error", text: t("pluginsPage.recommendedPrompts.lookupFailed") };
          host.setPageNotice(lookupNotice);
        }
      };
      clearLookupNotice();
      resolving = controller;
      host.publish();
      let catalog: PluginDiscoveryDetailResult;
      let inspection: PluginsInspectResult | undefined;
      let prompt: string | undefined;
      try {
        catalog = await loadPluginDiscoveryDetail(scope.client, catalogId, controller.signal);
        const local = findInstalled(catalog);
        if (
          isCurrent() &&
          catalog.plugin.id === catalogId &&
          isClawHubBundle(catalog, local) &&
          local?.clawhubPackage === catalog.detail.packageName &&
          local?.version &&
          catalog.detail.selectedRelease?.version !== local.version
        ) {
          catalog = await loadPluginDiscoveryDetail(
            scope.client,
            catalogId,
            controller.signal,
            local.version,
          );
        }
        if (!isCurrent() || catalog.plugin.id !== catalogId) {
          return;
        }
        if (catalog.detail.remoteError) {
          reportLookupFailure();
          return;
        }
        if (catalog.detail.origin !== "clawhub") {
          return;
        }
        const encoder = new TextEncoder();
        prompt = catalog.detail.recommendedPrompts?.find(
          (text) => bytesToHex(sha256(encoder.encode(text))) === example,
        );
        const installed = findInstalled(catalog);
        if (
          prompt &&
          installed &&
          isClawHubBundle(catalog, installed) &&
          matchesInstalledRelease(catalog, installed) &&
          !installedPrompts(installed)
        ) {
          const read = await inspectPlugin(scope.client, installed.id);
          if (
            read.plugin.installed &&
            read.source?.kind === "clawhub" &&
            read.source.packageName === catalog.detail.packageName
          ) {
            inspection = read;
          }
        }
      } catch {
        reportLookupFailure();
        return;
      } finally {
        if (resolving === controller) {
          resolving = null;
          host.publish();
        }
      }
      if (isCurrent() && prompt) {
        const installed = findInstalled(catalog);
        if (
          installed &&
          isClawHubBundle(catalog, installed) &&
          (!matchesInstalledRelease(catalog, installed) ||
            !installedPrompts(installed, inspection)?.includes(prompt))
        ) {
          return;
        }
        if (!installed && catalog.plugin.local.installed) {
          return;
        }
        await select(prompt, { catalog, installed }, true);
      }
    },
  };
}

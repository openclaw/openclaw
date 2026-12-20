import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { askOpenClaw } from "../../app/ask-openclaw.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { hasSensitiveConfigData } from "../../components/config-form.shared.ts";
import { t } from "../../i18n/index.ts";
import { registerPluginManagementEnglish } from "../../i18n/locales/en-plugin-management.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import type { PluginDiscoveryDetailResult, PluginListResult } from "../../lib/plugins/index.ts";
import { showToast } from "../../lib/toast.ts";
import { formatPluginHelpValue } from "./plugin-help-value.ts";
import type { PluginSettingsField } from "./settings-editor.tsx";

registerPluginManagementEnglish();

/** "Ask OpenClaw" on a plugin page: starts an ordinary chat that asks about the plugin or one setting. */
export function createPluginHelp(context: ApplicationContext) {
  let plugin: { id: string; name: string } | undefined;
  const help = {
    get available(): boolean {
      return plugin !== undefined;
    },

    update(model: {
      connected: boolean;
      result: PluginListResult | null;
      detail: { pluginId: string; catalog?: PluginDiscoveryDetailResult } | null;
      catalogDetail: { result: PluginDiscoveryDetailResult | null } | null;
    }): void {
      const installed = model.result?.plugins.find(
        (candidate) => candidate.installed && candidate.id === model.detail?.pluginId,
      );
      const catalog = model.detail?.catalog ?? model.catalogDetail?.result;
      const catalogPluginId = catalog?.plugin.local.pluginId ?? catalog?.detail.packageName;
      plugin =
        model.connected &&
        canCallGatewayMethod(context.gateway.snapshot, "sessions.create", "operator.write")
          ? installed
            ? { id: installed.id, name: installed.name }
            : catalog && catalogPluginId
              ? { id: catalogPluginId, name: catalog.plugin.catalog.name }
              : undefined
          : undefined;
    },

    get ask(): (field?: PluginSettingsField) => Promise<void> {
      const current = plugin;
      if (!current) {
        return async () => {};
      }
      const name = `${truncateUtf16Safe(current.name, 96)} (plugin id: ${current.id})`;
      return async (field) => {
        let question = t("custodian.pluginPromptSetup", { plugin: name });
        if (field) {
          const value = field.value === undefined ? field.schema.default : field.value;
          const sensitive = hasSensitiveConfigData(value, field.path, field.hints);
          question = [
            `${t("custodian.pluginHelpQuestion", { setting: truncateUtf16Safe(field.label, 96) })} — ${name}, plugins.entries.${current.id}.config.${field.path.join(".")}`,
            t("custodian.pluginHelpValue", { value: formatPluginHelpValue(value, sensitive) }),
          ].join("\n\n");
        }
        await askOpenClaw(context, question).catch((error: unknown) =>
          showToast({
            severity: "error",
            message: `${t("custodian.pluginHelpFailed")} ${formatUiError(error)}`,
          }),
        );
      };
    },
  };
  return help;
}

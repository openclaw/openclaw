import {
  setSetupChannelEnabled,
  createSetupTranslator,
  type ChannelSetupWizard,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/setup";
import { listWhatsAppAccountIds, resolveWhatsAppAuthDir } from "./accounts.js";
import { formatWhatsAppWebAuthStatusState, readWebAuthState } from "./auth-store.js";

const t = createSetupTranslator();

const channel = "whatsapp" as const;

async function readWhatsAppSetupLinkState(cfg: OpenClawConfig, accountId: string) {
  const { authDir } = resolveWhatsAppAuthDir({ cfg, accountId });
  return await readWebAuthState(authDir);
}

export const whatsappSetupWizard: ChannelSetupWizard = {
  channel,
  status: {
    configuredLabel: t("wizard.channels.statusLinked"),
    unconfiguredLabel: t("wizard.channels.statusNotLinked"),
    configuredHint: t("wizard.channels.statusLinked"),
    unconfiguredHint: t("wizard.channels.statusNotLinked"),
    configuredScore: 5,
    unconfiguredScore: 4,
    resolveConfigured: async ({ cfg, accountId }) => {
      for (const resolvedAccountId of accountId ? [accountId] : listWhatsAppAccountIds(cfg)) {
        if ((await readWhatsAppSetupLinkState(cfg, resolvedAccountId)) === "linked") {
          return true;
        }
      }
      return false;
    },
    resolveStatusLines: async ({ cfg, accountId }) => {
      const accounts = await Promise.all(
        (accountId ? [accountId] : listWhatsAppAccountIds(cfg)).map(async (id) => ({
          accountId: id,
          state: await readWhatsAppSetupLinkState(cfg, id),
        })),
      );
      const selected =
        accounts.find((account) => account.state === "linked") ??
        accounts.find((account) => account.state === "unstable");
      const labelAccountId = selected?.accountId ?? accountId;
      const label = labelAccountId ? `WhatsApp (${labelAccountId})` : "WhatsApp";
      const stateLabel = formatWhatsAppWebAuthStatusState(selected?.state ?? "not-linked");
      return [`${label}: ${stateLabel}`];
    },
  },
  resolveShouldPromptAccountIds: ({ shouldPromptAccountIds }) => shouldPromptAccountIds,
  credentials: [],
  finalize: async (params) =>
    await (await import("./setup-finalize.js")).finalizeWhatsAppSetup(params),
  disable: (cfg) => setSetupChannelEnabled(cfg, channel, false),
  onAccountRecorded: (accountId, options) => {
    options?.onAccountId?.(channel, accountId);
  },
};

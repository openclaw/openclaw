import {
  promptAccountId,
  resolveSetupAccountId,
  setSetupChannelEnabled,
  type ChannelSetupWizardAdapter,
} from "openclaw/plugin-sdk/setup";
import {
  listWhatsAppAccountIds,
  resolveDefaultWhatsAppAccountId,
  resolveWhatsAppAuthDir,
} from "./accounts.js";

const channel = "whatsapp" as const;

export const whatsappSetupWizard: ChannelSetupWizardAdapter = {
  channel,
  async getStatus({ cfg, accountOverrides }) {
    const { formatWhatsAppWebAuthStatusState, readWebAuthState } = await import("./auth-store.js");
    const accountId = accountOverrides[channel];
    const ids = accountId ? [accountId] : listWhatsAppAccountIds(cfg);
    const accounts = await Promise.all(
      ids.map(async (id) => {
        const { authDir } = resolveWhatsAppAuthDir({ cfg, accountId: id });
        return { accountId: id, state: await readWebAuthState(authDir) };
      }),
    );
    const selected =
      accounts.find((account) => account.state === "linked") ??
      accounts.find((account) => account.state === "unstable");
    const configured = selected?.state === "linked";
    const labelAccountId = selected?.accountId ?? accountId;
    const label = labelAccountId ? `WhatsApp (${labelAccountId})` : "WhatsApp";
    const stateLabel = formatWhatsAppWebAuthStatusState(selected?.state ?? "not-linked");
    return {
      channel,
      configured,
      statusLines: [`${label}: ${stateLabel}`],
      selectionHint: configured ? "linked" : "not linked",
      quickstartScore: configured ? 5 : 4,
    };
  },
  async configure(ctx) {
    const { cfg, accountOverrides, shouldPromptAccountIds, prompter } = ctx;
    const defaultAccountId = resolveDefaultWhatsAppAccountId(cfg);
    const override = accountOverrides[channel];
    const accountId =
      shouldPromptAccountIds && !override?.trim()
        ? await promptAccountId({
            cfg,
            prompter,
            label: "WhatsApp",
            listAccountIds: listWhatsAppAccountIds,
            defaultAccountId,
          })
        : resolveSetupAccountId({ accountId: override, defaultAccountId });
    const { finalizeWhatsAppSetup } = await import("./setup-finalize.js");
    const result = await finalizeWhatsAppSetup({ ...ctx, accountId });
    return { ...result, accountId };
  },
  disable: (cfg) => setSetupChannelEnabled(cfg, channel, false),
  onAccountRecorded: (accountId, options) => {
    options?.onAccountId?.(channel, accountId);
  },
};

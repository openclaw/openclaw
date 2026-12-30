import type { SystemAgentChatQuestion } from "../../packages/gateway-protocol/src/index.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isSecretRef, normalizeSecretInputString } from "../config/types.secrets.js";
import { resolveUserPath, shortenHomePath } from "../utils.js";
import { createSetupTranslator, resolveWizardLocale } from "../wizard/i18n/index.js";
import type { SystemAgentChatEngine } from "./chat-engine.js";

export async function buildOnboardingWelcome(params: {
  engine: SystemAgentChatEngine;
  workspace?: string;
  agentName?: string;
  locale?: string;
  localRecovery?: true;
}) {
  const translate = createSetupTranslator({
    keyPrefix: "wizard.onboardingWelcome",
    locale: params.locale === undefined ? undefined : resolveWizardLocale(params.locale),
  });
  const overview = await params.engine.loadOverview();
  let authoredConfig: OpenClawConfig | undefined;
  if (overview.config.exists && overview.config.valid) {
    try {
      const { readConfigFileSnapshot } = await import("../config/config.js");
      const snapshot = await readConfigFileSnapshot();
      authoredConfig = snapshot.sourceConfig ?? snapshot.config ?? {};
    } catch {}
  }
  const auth = authoredConfig?.gateway?.auth;
  const hasAuthMode = normalizeSecretInputString(auth?.mode) !== undefined;
  const hasAuthSecret =
    isSecretRef(auth?.token) ||
    normalizeSecretInputString(auth?.token) !== undefined ||
    isSecretRef(auth?.password) ||
    normalizeSecretInputString(auth?.password) !== undefined;
  const hasWizardMetadata =
    authoredConfig?.wizard !== undefined && Object.keys(authoredConfig.wizard).length > 0;
  const hasAuthoredSetup = hasWizardMetadata || hasAuthMode || hasAuthSecret;
  const localSetup =
    params.localRecovery === true &&
    overview.config.exists &&
    overview.config.valid &&
    authoredConfig !== undefined &&
    authoredConfig?.gateway?.mode !== "remote"
      ? await (
          await import("../state/local-onboarding-state.js")
        ).readLocalOnboardingStateForConfigAsync(overview.config.path, authoredConfig)
      : undefined;
  const pendingSetup = localSetup?.status === "pending" ? localSetup : undefined;
  const setupModel = (overview.defaultModel ?? overview.setupModel)?.trim();
  const requestedWorkspace = params.workspace?.trim()
    ? resolveUserPath(params.workspace.trim())
    : undefined;
  const authoredWorkspace = authoredConfig?.agents?.defaults?.workspace?.trim()
    ? resolveUserPath(authoredConfig.agents.defaults.workspace.trim())
    : undefined;
  if (
    hasAuthoredSetup &&
    !pendingSetup &&
    setupModel &&
    (!requestedWorkspace || requestedWorkspace === authoredWorkspace)
  ) {
    const { formatSystemAgentOnboardingWelcome } = await import("./overview.js");
    const welcome = formatSystemAgentOnboardingWelcome(overview, translate);
    params.engine.noteAssistantMessage(welcome);
    const question: SystemAgentChatQuestion = {
      id: "onboarding-next-step",
      header: translate("nextStep"),
      question: translate("firstAction"),
      options: [
        {
          label: translate("talkToAgent"),
          reply: "talk to agent",
          recommended: true,
          description: translate("meetAgent"),
        },
        { label: translate("connectWhatsApp"), reply: "connect whatsapp" },
        { label: translate("connectTelegram"), reply: "connect telegram" },
        { label: translate("allChannels"), reply: "channels" },
      ],
      isOther: true,
      skipAction: "exit",
    };
    return { text: welcome, question };
  }
  if (!setupModel) {
    throw new Error(
      "OpenClaw onboarding requires working inference first. Run `openclaw onboard` on the machine running OpenClaw to configure and verify a default model.",
    );
  }

  const workspace = resolveUserPath(
    pendingSetup?.workspace ||
      requestedWorkspace ||
      authoredWorkspace ||
      (await import("../commands/onboard-helpers.js")).DEFAULT_WORKSPACE,
  );

  params.engine.propose({
    kind: "setup",
    workspace,
    ...(params.agentName ? { agentName: params.agentName } : {}),
  });
  const welcome = [
    `## ${translate(overview.defaultModel ? "hatchIntro" : "setupIntro")}`,
    "",
    translate("machineIntro"),
    "",
    `- ${translate(overview.defaultModel ? "verifiedAi" : "verifiedSetupAi", { model: setupModel })}`,
    `- ${translate("workspace", { workspace: shortenHomePath(workspace) })}`,
    `- ${translate("localGateway")}`,
    "",
    translate("applyPrompt"),
    "",
    translate("security"),
    translate(overview.defaultModel ? "afterSetup" : "setupModelNext"),
  ].join("\n");
  params.engine.noteAssistantMessage(welcome);
  const question: SystemAgentChatQuestion = {
    id: "onboarding-apply-setup",
    header: translate("readyWhenYouAre"),
    question: translate("applyQuestion"),
    options: [
      { label: translate("applyYes"), reply: "yes", recommended: true },
      {
        label: translate("inspectChanges"),
        reply: "what exactly will you set up?",
        description: translate("askBeforeWriting"),
      },
    ],
    isOther: true,
  };
  return { text: welcome, question };
}

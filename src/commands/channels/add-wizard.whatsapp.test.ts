import { mkdir } from "node:fs/promises";
import { expect, it } from "vitest";
import { withTestChannelRegistry } from "../../channels/message-access/host-ingress.test-support.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { readConfigFileSnapshotForWrite, type OpenClawConfig } from "../../config/config.js";
import { withRegisteredChannelIngress } from "../../plugin-sdk/test-helpers/registered-channel-ingress.js";
import type { PluginRuntime } from "../../plugins/runtime/types.js";
import { createNonExitingRuntime } from "../../runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createQueuedWizardPrompter } from "../../test-utils/plugin-setup-wizard.js";
import { runChannelsAddWizardFlow } from "./add-wizard.js";

const { whatsappPlugin } = await loadBundledPluginFacade<{ whatsappPlugin: ChannelPlugin }>({
  pluginId: "whatsapp",
  artifactBasename: "channel-plugin-api.js",
});
const { setWhatsAppRuntime, resolveWhatsAppInboundPolicy, resolveWhatsAppIngressAccess } =
  await loadBundledPluginFacade<{
    setWhatsAppRuntime: (runtime: PluginRuntime) => void;
    resolveWhatsAppInboundPolicy: (params: {
      cfg: OpenClawConfig;
      accountId: string;
      selfE164: string;
    }) => unknown;
    resolveWhatsAppIngressAccess: (params: {
      cfg: OpenClawConfig;
      policy: unknown;
      isGroup: boolean;
      conversationId: string;
      senderId: string;
    }) => Promise<{ senderAccess: { decision: string } }>;
  }>({ pluginId: "whatsapp", artifactBasename: "test-api.js" });

const groupSender = "+15550101002";

it.each([
  { initial: "open", account: {}, groupDecision: "block" },
  {
    initial: "disabled",
    account: { dmPolicy: "disabled", allowFrom: [groupSender] },
    groupDecision: "allow",
  },
])(
  "keeps Personal access when naming Work with initially $initial DMs",
  async ({ account, groupDecision }) => {
    await withOpenClawTestState({ label: "whatsapp-name" }, async (state) => {
      const owner = "+15550101001";
      const authDir = state.path("existing");
      await mkdir(authDir);
      const other = { name: "Spare", dmPolicy: "disabled" };
      await state.writeConfig({
        channels: {
          whatsapp: {
            enabled: true,
            dmPolicy: "open",
            allowFrom: ["*"],
            groupPolicy: "allowlist",
            accounts: { Work: { name: "Before", authDir, ...account }, other },
          },
        },
      });

      const { prompter } = createQueuedWizardPrompter({
        selectValues: ["whatsapp", "Work", "personal", "__done__"],
        confirmValues: [true, false, true, false],
        textValues: [owner, "Personal line"],
      });
      await withTestChannelRegistry(whatsappPlugin, async () => {
        const writeSnapshot = await readConfigFileSnapshotForWrite();
        expect(writeSnapshot.snapshot.valid).toBe(true);
        await runChannelsAddWizardFlow({
          writeSnapshot,
          runtime: createNonExitingRuntime(),
          prompter,
        });
      });

      const { snapshot } = await readConfigFileSnapshotForWrite();
      expect(snapshot.valid).toBe(true);
      const cfg = snapshot.runtimeConfig;
      const policy = resolveWhatsAppInboundPolicy({ cfg, accountId: "work", selfE164: owner });
      await withRegisteredChannelIngress(
        { plugin: whatsappPlugin, config: cfg, setRuntime: setWhatsAppRuntime },
        async () => {
          const decision = async (senderId: string, isGroup = false) => {
            const access = await resolveWhatsAppIngressAccess({
              cfg,
              policy,
              isGroup,
              conversationId: isGroup ? "120363424282127706@g.us" : senderId,
              senderId,
            });
            return access.senderAccess.decision;
          };
          expect(await decision(owner)).toBe("allow");
          expect(await decision(groupSender)).toBe("block");
          expect(await decision(groupSender, true)).toBe(groupDecision);
        },
      );
      const saved = snapshot.sourceConfig.channels?.whatsapp;
      expect(saved?.dmPolicy).toBe("open");
      expect(saved?.allowFrom).toEqual(["*"]);
      expect(saved?.accounts).toEqual({
        Work: expect.objectContaining({
          name: "Personal line",
          authDir,
          dmPolicy: "allowlist",
          allowFrom: ["15550101001"],
        }),
        other,
      });
    });
  },
);

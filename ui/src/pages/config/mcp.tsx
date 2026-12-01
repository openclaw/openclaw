import type { JSX } from "@solidjs/web";
import { For } from "solid-js";
import {
  McpServersCard,
  type McpServerEditorRenderer,
} from "../../components/mcp-servers-card.tsx";
import { CopyButton } from "../../components/solid/copy-button.tsx";
import { SettingsDisclosure } from "../../components/solid/settings-disclosure.tsx";
import { SettingsPage } from "../../components/solid/settings-ui.tsx";
import { registerMcpManagementEnglish } from "../../i18n/locales/en-mcp-management.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";

registerEnglishCatalog(registerMcpManagementEnglish);

const MCP_DOCS_URL = "https://docs.openclaw.ai/tools/mcp";

const OPERATOR_COMMANDS = [
  "openclaw mcp status --verbose",
  "openclaw mcp doctor --probe",
  "openclaw mcp reload",
] as const;

export type McpViewProps = {
  linkedSetting?: string | null;
  /** Schema editor for what is not one server's; it owns autosave status and the restart banner. */
  editor: JSX.Element;
  renderServerEditor?: McpServerEditorRenderer;
};

export function Mcp(props: McpViewProps) {
  return (
    <section class="mcp-page">
      <SettingsPage>
        <McpServersCard
          docsUrl={MCP_DOCS_URL}
          linkedSetting={props.linkedSetting}
          renderEditor={props.renderServerEditor}
        />
      </SettingsPage>
      {props.editor}
      <SettingsPage>
        <SettingsDisclosure
          setting="mcpPage.operatorCommands"
          class="mcp-page__commands"
          title={t("mcpPage.operatorCommands")}
          description={t("mcpPage.operatorCommandsHint")}
        >
          <For each={OPERATOR_COMMANDS}>
            {(command) => (
              <div class="settings-row mcp-command" data-settings-info>
                <code>{command}</code>
                <CopyButton text={command} idleLabel={t("common.copy")} iconFeedback />
              </div>
            )}
          </For>
        </SettingsDisclosure>
      </SettingsPage>
    </section>
  );
}

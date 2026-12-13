import { createSignal, createUniqueId, onSettled } from "solid-js";
import { Icon } from "../../components/solid/icon.tsx";
import { Menu, type MenuEntry } from "../../components/solid/menu.tsx";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { showToast } from "../../lib/toast.ts";

// Holds the selected agent's actions. New agent and Refresh join them on the phone.
export function AgentsPageMenu(props: {
  agentId: string | null;
  canCreateAgent: boolean;
  canSetDefault: boolean;
  canDeleteAgent: boolean;
  defaultLabel: string;
  defaultDisabled: boolean;
  pinLabel: string;
  deletingAgent: boolean;
  onDelete: (agentId: string) => void;
  showPhoneActions: boolean;
  createLabel: string;
  createDisabled: boolean;
  onCreate: () => void;
  refreshLabel: string;
  refreshDisabled: boolean;
  onSetDefault: (agentId: string) => void;
  onTogglePinned: (agentId: string) => void;
  onRefresh: () => void;
}) {
  const id = createUniqueId();
  const [copied, setCopied] = createSignal(false);
  let copyToastAnchor: HTMLDivElement | undefined;
  let copyAttempt = 0;
  onSettled(() => () => {
    copyAttempt += 1;
  });
  const items = (): MenuEntry[] => [
    ...(props.showPhoneActions && props.canCreateAgent
      ? [
          {
            id: "create",
            label: props.createLabel,
            disabled: props.createDisabled,
          },
        ]
      : []),
    ...(props.agentId
      ? [
          {
            id: "copy",
            label: t("agents.copyId"),
            content: <span role="status">{t(copied() ? "common.copied" : "agents.copyId")}</span>,
            closeOnSelect: false,
          },
          ...(props.canSetDefault
            ? [{ id: "default", label: props.defaultLabel, disabled: props.defaultDisabled }]
            : []),
          { id: "pin", label: props.pinLabel },
          ...(props.canDeleteAgent
            ? [
                {
                  id: "delete",
                  label: t("common.delete"),
                  icon: props.deletingAgent ? (
                    <span class="btn__spinner" aria-hidden="true" />
                  ) : (
                    <Icon name="trash" />
                  ),
                  variant: "danger",
                  disabled: props.deletingAgent,
                  attributes: { "aria-busy": props.deletingAgent ? "true" : undefined },
                } satisfies MenuEntry,
              ]
            : []),
        ]
      : []),
    ...(props.showPhoneActions
      ? [{ id: "refresh", label: props.refreshLabel, disabled: props.refreshDisabled }]
      : []),
  ];
  return (
    <Menu
      id={id}
      lazy
      class="agents-page-menu"
      label={t("browser.moreActions")}
      placement="bottom-end"
      pointerFocus="trigger"
      triggerClass="btn btn--sm agents-page-menu__trigger"
      triggerAttributes={{ "aria-busy": props.deletingAgent ? "true" : undefined }}
      trigger={
        props.deletingAgent ? (
          <span class="btn__spinner" aria-hidden="true" />
        ) : (
          <Icon name="moreHorizontal" />
        )
      }
      items={items()}
      onBeforeShow={() => {
        copyAttempt += 1;
        setCopied(false);
      }}
      onSelect={(item) => {
        const agentId = props.agentId;
        if (item.id === "create") {
          props.onCreate();
        } else if (item.id === "refresh") {
          props.onRefresh();
        } else if (agentId && item.id === "copy") {
          const attempt = ++copyAttempt;
          const failureMessage = t("common.copyFailed");
          const isCurrent = () => attempt === copyAttempt && props.agentId === agentId;
          let failed = false;
          void copyToClipboard(agentId, undefined, () => {
            failed = true;
          }).then((success) => {
            if (!isCurrent()) {
              return;
            }
            if (success) {
              setCopied(true);
            } else if (failed) {
              setCopied(false);
              showToast({
                severity: "error",
                message: failureMessage,
                anchor: copyToastAnchor,
              });
            }
          });
        } else if (agentId && item.id === "default") {
          props.onSetDefault(agentId);
        } else if (agentId && item.id === "pin") {
          props.onTogglePinned(agentId);
        } else if (agentId && item.id === "delete") {
          props.onDelete(agentId);
        }
      }}
    >
      <div
        aria-hidden="true"
        class="agents-page-menu__toast-anchor"
        ref={(element) => {
          copyToastAnchor = element;
        }}
      />
    </Menu>
  );
}

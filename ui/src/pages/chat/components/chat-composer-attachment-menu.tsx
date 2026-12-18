import { Icon } from "../../../components/solid/icon.tsx";
import type { MenuEntry, MenuHandle, MenuItem } from "../../../components/solid/menu.tsx";
import { t } from "../../../lib/reactive/i18n.ts";
import { uploadsEnabled } from "../../../lib/uploads.ts";
import { useNativeAttachmentSourceMenu } from "./chat-attachment-picker-policy.ts";
import type { ChatComposerPlusMenuContentProps } from "./chat-composer-plus-menu.types.ts";

export function composerAttachmentMenuItems(
  mode: "off" | "images" | "all",
  audioEnabled: boolean,
  audioDisabled: boolean,
): MenuEntry[] {
  if (mode === "off") {
    return [];
  }
  const sources: MenuEntry[] = [];
  const mediaOption =
    mode === "images"
      ? (["photo", "image", t("chat.composer.attachPhoto")] as const)
      : (["media", "image", t("chat.composer.attachMedia")] as const);
  const nativeSourceMenu = useNativeAttachmentSourceMenu();
  for (const [id, icon, label] of nativeSourceMenu
    ? ([["file", "paperclip", t("chat.composer.attach")]] as const)
    : ([
        ["camera", "camera", t("chat.composer.cameraInput")],
        mediaOption,
        ...(mode === "images"
          ? []
          : ([["file", "paperclip", t("chat.composer.attachFileOption")]] as const)),
      ] as const)) {
    sources.push({
      id,
      label,
      class: nativeSourceMenu
        ? "agent-chat__attach-menu-option agent-chat__capability-menu-item"
        : "agent-chat__attach-menu-option",
      icon: <Icon name={icon} />,
    });
  }
  const items: MenuEntry[] = [];
  if (mode === "all" && audioEnabled) {
    items.push({
      id: "audio",
      disabled: audioDisabled,
      label: t("chat.composer.recordAudio"),
      class: "agent-chat__capability-menu-item",
      icon: <Icon name="mic" />,
    });
  }
  items.push({
    kind: "group",
    id: "attachment-sources",
    class: sources.length === 1 ? undefined : "agent-chat__attachment-sources",
    items: sources,
  });
  return items;
}

export function handleComposerAttachmentSelection(
  value: string,
  event: CustomEvent<MenuItem>,
  menu: MenuHandle,
  props: ChatComposerPlusMenuContentProps,
): boolean {
  if (
    !uploadsEnabled(props.attachments.uploadConfig) ||
    (value !== "audio" &&
      value !== "camera" &&
      value !== "photo" &&
      value !== "file" &&
      value !== "media")
  ) {
    return false;
  }
  event.preventDefault();
  const { overlay } = menu;
  const { surface } = overlay;
  props.inputHandle.open(value, () => {
    const presentation = ["animation-name", "transition-property"].map((name) => ({
      name,
      value: surface.style.getPropertyValue(name),
      priority: surface.style.getPropertyPriority(name),
    }));
    for (const { name } of presentation) {
      surface.style.setProperty(name, "none");
    }
    try {
      return overlay.request(false, "none") && !surface.matches(":popover-open");
    } finally {
      for (const { name, value: previousValue, priority } of presentation) {
        if (previousValue) {
          surface.style.setProperty(name, previousValue, priority);
        } else {
          surface.style.removeProperty(name);
        }
      }
    }
  });
  return true;
}

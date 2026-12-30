import { Icon, type IconName } from "./solid/icon.tsx";
import type { MenuItem } from "./solid/menu.tsx";

export function sessionMenuIcon(name: IconName) {
  return (
    <span class="session-menu__icon" aria-hidden="true">
      <Icon name={name} />
    </span>
  );
}

export function sessionMenuItem(
  entry: Pick<MenuItem, "id" | "label" | "disabled" | "attributes" | "details"> & {
    icon: IconName;
  },
): MenuItem {
  const destructive = entry.id === "delete";
  return {
    ...entry,
    class: ["session-menu__item", { "session-menu__item--destructive": destructive }],
    variant: destructive ? "danger" : undefined,
    icon: sessionMenuIcon(entry.icon),
    content: <span class="session-menu__text">{entry.label}</span>,
  };
}

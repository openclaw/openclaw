import { onSettled } from "solid-js";
import type { MenuEntry, MenuItem } from "../../../components/solid/menu.tsx";
import { createLayoutMeasurement } from "../../../lib/reactive/layout-measurement.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import type { ChatComposerPlusMenuResolvedProps } from "./chat-composer-plus-menu.types.ts";

type ChatComposerPlusMenuFrameProps = ChatComposerPlusMenuResolvedProps & {
  items: () => readonly MenuEntry[];
  height?: number;
  select: (item: MenuItem, event: CustomEvent<MenuItem>) => void;
  onBody?: (element: HTMLDivElement) => void;
};

export function ChatComposerPlusMenuFrame(props: ChatComposerPlusMenuFrameProps) {
  let body!: HTMLDivElement;
  const measure = createLayoutMeasurement(
    () => ({ items: props.items(), height: props.height, root: props.view === "root" }),
    (layout) => {
      if (!body || !layout) {
        return undefined;
      }
      const { surface: panel, trigger } = props.readMenu().overlay;
      if (panel.hasAttribute("data-picker-phone-sheet")) {
        // The phone sheet follows the shell's visible viewport, including the keyboard.
        return () => {
          panel.style.removeProperty("height");
          body.style.justifyContent = "";
        };
      }
      const style = getComputedStyle(panel);
      // The native popover can flip below the trigger. Keep root rows at the
      // trigger-facing edge while its height eases back from a longer submenu.
      const alignEnd =
        layout.root &&
        trigger &&
        panel.getBoundingClientRect().bottom <= trigger.getBoundingClientRect().top;
      // Measure content without the opening scale or the scroll viewport's current clamp.
      const contentHeight = [...body.children].reduce((total, child) => {
        if (!(child instanceof HTMLElement)) {
          return total;
        }
        const childStyle = getComputedStyle(child);
        return (
          total +
          Math.max(child.scrollHeight, Number.parseFloat(childStyle.height) || 0) +
          Number.parseFloat(childStyle.marginTop) +
          Number.parseFloat(childStyle.marginBottom)
        );
      }, 0);
      const staticHeight = Math.ceil(
        (layout.height ?? contentHeight) +
          Number.parseFloat(style.paddingTop) +
          Number.parseFloat(style.paddingBottom) +
          Number.parseFloat(style.borderTopWidth) +
          Number.parseFloat(style.borderBottomWidth),
      );
      return () => {
        body.style.justifyContent = alignEnd ? "safe end" : "";
        panel.style.height = `${staticHeight}px`;
      };
    },
    { targets: () => (body ? [body] : []), fonts: true },
  );
  onSettled(() => {
    const stopToggle = listen(body, "toggle", measure, { capture: true });
    props.onReady({
      items: props.items,
      select: (item, event) => props.select(item, event),
      navigate: (value) => props.menu.onNavigate(value === "manage-skills" ? "skills" : "plugins"),
    });
    return () => {
      stopToggle();
      props.onReady(undefined);
    };
  });
  return (
    <div
      ref={(element) => {
        body = element;
        props.onBody?.(element);
      }}
      class="agent-chat__capability-menu-body"
      style={{ height: props.height === undefined ? undefined : `${props.height}px` }}
    >
      {props.renderItems(props.items)}
    </div>
  );
}

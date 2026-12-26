import {
  machine,
  connect,
  type Props as MenuProps,
  type Service as MenuService,
  type Api,
} from "@zag-js/menu";
import { isPointInPolygon } from "@zag-js/rect-utils";
import { VanillaMachine } from "@zag-js/vanilla";
import { focusProgrammatically } from "../../lib/programmatic-focus.ts";
import { listen } from "../../lib/reactive/listener.ts";
import type { Overlay } from "../overlay-lifecycle.ts";
import { containsComposed } from "../overlay-registry.ts";
import { revealInScrollRegion } from "../scroll-state.ts";
import {
  focusMenuRow,
  MENU_FORM_CONTROL_SELECTOR,
  preventMenuTriggerPointerFocus,
} from "./menu-form-controls.ts";
import { menuPropNormalizer } from "./menu-runtime-props.ts";

type MenuNavigationItem = { value: string; disabled?: boolean; label?: string };

export type MenuRuntime = {
  service: MenuService;
  read(): Api;
  start(): () => void;
  updateInputs(
    dir: "ltr" | "rtl",
    catalog: readonly MenuNavigationItem[] | undefined,
    selected: string | null | undefined,
  ): void;
  pointerDelta(x: number): number;
  item(
    api: Api,
    value: string,
    disabled?: boolean,
    type?: "checkbox" | "radio",
    checked?: boolean,
    label?: string,
  ): Record<string, unknown>;
  trigger(
    parentBinding?: MenuRuntime,
    disabled?: boolean,
  ): Record<string, unknown> & {
    onKeyDown(event: KeyboardEvent): void;
    onPointerMove(event: PointerEvent): void;
  };
  content(): Record<string, unknown> & { onKeyDown(event: KeyboardEvent): void };
  keydown(event: KeyboardEvent): void;
};

export type MenuNavigationOptions = {
  ids?: MenuProps["ids"];
  surface?: "menu" | "listbox";
  focus?: "item" | "retain";
  reveal?: "surface" | "caller";
  pointerFocus?: () => "menu" | "trigger";
  items?: () => readonly MenuNavigationItem[];
  virtualized?: () => boolean;
  value?: () => string | null;
};

export function createMenuRuntime(
  overlay: Overlay,
  direction: () => "ltr" | "rtl",
  parent: MenuService | undefined,
  options: MenuNavigationOptions,
  listId: string,
  items: (ordered?: boolean, value?: string) => HTMLElement[],
  notify: () => void,
  onSelect: (value: string) => void,
): MenuRuntime {
  // Keep caller-provided ID getters live when supplying the shared list ID.
  const idDescriptors = Object.getOwnPropertyDescriptors(options.ids ?? {});
  idDescriptors.list = { value: listId, configurable: true, enumerable: true, writable: true };
  const ids = Object.defineProperties({}, idDescriptors);
  let lastPointerX: number | undefined;
  let lastPointerY: number | undefined;
  let focusFromKeyboard = false;
  let pointerHighlight = false;
  let inputCatalog: readonly MenuNavigationItem[] | undefined;
  let inputSelection: string | null | undefined;
  const ownsTarget = (target: HTMLElement) =>
    ![...overlay.children].some((child) => child.open && containsComposed(child.surface, target)) &&
    (options.surface === "listbox"
      ? overlay.surface.contains(target)
      : target.closest('[role="menu"]') === overlay.surface);
  const focusItem = (service: MenuService) => {
    const retain = options.focus === "retain";
    if (
      !overlay.open ||
      (retain && (options.reveal === "caller" || options.virtualized?.() || pointerHighlight))
    ) {
      return;
    }
    const active = retain ? null : service.scope.getActiveElement();
    if (!focusFromKeyboard && active?.matches("input, textarea, select")) {
      return;
    }
    const id = service.computed("highlightedId");
    const rows = items(false);
    const node = id ? rows.find((item) => item.id === id) : undefined;
    if (retain) {
      if (node) {
        revealInScrollRegion(overlay.surface, node);
      }
      return;
    }
    for (const item of rows) {
      const tabIndex = item === node ? 0 : -1;
      if (item.tabIndex !== tabIndex) {
        item.tabIndex = tabIndex;
      }
    }
    if (
      node &&
      focusFromKeyboard &&
      ![...overlay.children].some((child) => child.open && containsComposed(child.surface, active))
    ) {
      focusMenuRow(node);
    }
  };
  const virtualCatalog = () =>
    options.surface === "listbox" && options.virtualized?.() ? options.items?.() : undefined;
  const isEnabled = (item: MenuNavigationItem) => !item.disabled;
  const resolveHighlight = (
    rows: readonly MenuNavigationItem[],
    selected: string | null | undefined,
    current?: string | null,
  ) => {
    // On refresh, a still-enabled highlight wins even if the selection came first.
    const preferred = current ?? selected;
    let fallback: string | null = null;
    for (const row of rows) {
      if (!isEnabled(row)) {
        continue;
      }
      if (preferred == null || row.value === preferred) {
        return row.value;
      }
      if (fallback === null || row.value === selected) {
        fallback = row.value;
      }
    }
    return fallback;
  };
  const enabledVirtualItems = () => virtualCatalog()?.filter(isEnabled);
  const actions = machine.implementations?.actions;
  const highlightAdjacent =
    (forward: boolean): NonNullable<typeof actions>["highlightNextItem"] =>
    (params) => {
      const rows = virtualCatalog();
      if (!rows) {
        actions?.[forward ? "highlightNextItem" : "highlightPrevItem"]?.(params);
        return;
      }
      const active = params.context.get("highlightedValue");
      const loop = params.event.loop ?? params.prop("loopFocus");
      let first: string | null = null;
      let previous: string | null = null;
      let found = false;
      // Both directions start at the first enabled match, even when values repeat.
      for (const row of rows) {
        if (!isEnabled(row)) {
          continue;
        }
        first ??= row.value;
        if (forward && found) {
          params.context.set("highlightedValue", row.value);
          return;
        }
        if (!found && row.value === active) {
          if (!forward && previous !== null) {
            params.context.set("highlightedValue", previous);
            return;
          }
          found = true;
        }
        previous = row.value;
      }
      const edge = forward ? first : previous;
      params.context.set("highlightedValue", found && !loop ? active : edge);
    };
  const highlightBoundary = (last: boolean, event: string, set: (value: string | null) => void) => {
    queueMicrotask(() => {
      const rows = virtualCatalog();
      if (!overlay.open || !rows) {
        return;
      }
      const selected =
        event === (last ? "END" : "HOME")
          ? undefined
          : rows.find((row) => isEnabled(row) && row.value === options.value?.());
      set(
        selected?.value ?? (last ? rows.findLast(isEnabled) : rows.find(isEnabled))?.value ?? null,
      );
    });
  };
  // SAFETY: The pinned menu machine defines its complete computed map.
  const computed = machine.computed!;
  const adapted: typeof machine = {
    ...machine,
    watch({ track, action, context }) {
      track([() => context.get("isSubmenu")], () => action(["setSubmenuPlacement"]));
      track([() => context.hash("anchorPoint")], () => {
        if (context.get("anchorPoint")) {
          action(["reposition"]);
        }
      });
    },
    computed: {
      ...computed,
      highlightedId(params) {
        const value = params.context.get("highlightedValue");
        return options.surface === "listbox"
          ? value == null
            ? null
            : `${params.scope.id}:${value}`
          : ((value == null ? null : items(false, value)[0]?.id) ?? computed.highlightedId(params));
      },
    },
    implementations: {
      ...machine.implementations,
      effects: {
        ...machine.implementations?.effects,
        trackPositioning() {},
        trackInteractOutside() {},
        scrollToHighlightedItem() {},
        waitForCloseDelay(params) {
          const wait = () =>
            // SAFETY: the pinned menu effect returns its timer cleanup; Zag's shared type also permits watch effects.
            machine.implementations!.effects!.waitForCloseDelay!(params) as VoidFunction;
          let cancel = wait();
          const keepMoving = () => {
            cancel();
            cancel = wait();
          };
          const doc = params.scope.getDoc();
          const stopMoving = listen(doc, "pointermove", keepMoving);
          return () => {
            stopMoving();
            cancel();
          };
        },
      },
      actions: {
        ...actions,
        highlightFirstItem(params) {
          if (virtualCatalog()) {
            highlightBoundary(false, params.event.type, (value) =>
              params.context.set("highlightedValue", value),
            );
            return;
          }
          if (options.surface !== "listbox" && params.event.type !== "HOME") {
            const initial = items().find(
              (item) =>
                item.hasAttribute("data-initial-focus") &&
                !item.matches(":disabled") &&
                item.getAttribute("aria-disabled") !== "true",
            );
            if (initial) {
              params.context.set("highlightedValue", initial.getAttribute("data-value"));
              return;
            }
          }
          machine.implementations?.actions?.highlightFirstItem?.(params);
        },
        highlightLastItem(params) {
          if (virtualCatalog()) {
            highlightBoundary(true, params.event.type, (value) =>
              params.context.set("highlightedValue", value),
            );
          } else {
            machine.implementations?.actions?.highlightLastItem?.(params);
          }
        },
        setHighlightedItem(params) {
          if (options.surface === "listbox") {
            const target = params.event.target;
            params.context.set(
              "highlightedValue",
              params.event.value ??
                (target instanceof HTMLElement ? target.dataset.value : null) ??
                null,
            );
          } else {
            machine.implementations?.actions?.setHighlightedItem?.(params);
          }
        },
        highlightNextItem: highlightAdjacent(true),
        highlightPrevItem: highlightAdjacent(false),
        highlightMatchedItem(params) {
          const rows = enabledVirtualItems();
          if (!rows) {
            machine.implementations?.actions?.highlightMatchedItem?.(params);
            return;
          }
          const search = params.refs.get("typeaheadState").type(params.event.key);
          if (!search) {
            return;
          }
          const repeated =
            search.length > 1 && Array.from(search).every((char) => char === search[0]);
          const query = repeated ? search[0]! : search;
          const active = params.context.get("highlightedValue");
          const index = rows.findIndex((row) => row.value === active);
          const ordered = index < 0 ? rows : [...rows.slice(index), ...rows.slice(0, index)];
          const match = ordered.find((row) => {
            if (query.length === 1 && row.value === active) {
              return false;
            }
            const text = (row.label ?? row.value)
              .split("")
              .map((char) => {
                const code = char.charCodeAt(0);
                return code > 0 && code < 128
                  ? char
                  : code >= 128 && code <= 255
                    ? `\\x${code.toString(16)}`
                    : "";
              })
              .join("")
              .trim();
            return text.toLowerCase().startsWith(query.toLowerCase());
          });
          if (match) {
            params.context.set("highlightedValue", match.value);
          }
        },
        clickHighlightedItem(params) {
          const rows = virtualCatalog();
          if (rows) {
            const value = params.context.get("highlightedValue");
            if (value !== null && rows.some((row) => row.value === value && isEnabled(row))) {
              onSelect(value);
            }
          } else {
            machine.implementations?.actions?.clickHighlightedItem?.(params);
          }
        },
        reposition() {},
        focusTrigger() {},
        focusMenu() {},
        focusParentMenu() {},
        closeSiblingMenus() {},
        setIntentPolygon(params) {
          const trigger = overlay.trigger;
          if (!trigger) {
            return;
          }
          const box = overlay.surface.getBoundingClientRect();
          const anchor = trigger.getBoundingClientRect();
          params.context.set("currentPlacement", box.x < anchor.x ? "left-start" : "right-start");
          machine.implementations?.actions?.setIntentPolygon?.(params);
        },
      },
    },
  };
  let props: MenuProps = {
    id: overlay.id,
    ids,
    getRootNode: () => {
      const surface = overlay.surface;
      const root = surface?.getRootNode();
      return root instanceof ShadowRoot ? root : (surface?.ownerDocument ?? document);
    },
    dir: "ltr",
    open: false,
    loopFocus: true,
    closeOnSelect: false,
    "aria-label": overlay.id,
    onOpenChange({ open }) {
      if (open && overlay.open && focusFromKeyboard) {
        focusItem(service.service);
      }
      const restore = !open && containsComposed(overlay.surface, service.scope.getActiveElement());
      const handoff =
        open &&
        [...(overlay.parent?.children ?? [])].some(
          (sibling) => sibling !== overlay && sibling.containsFocus(),
        );
      if (
        !overlay.request(
          open,
          open && (focusFromKeyboard || handoff) ? "first" : restore ? "return" : "none",
        )
      ) {
        service.send({ type: overlay.open ? "CONTROLLED.OPEN" : "CONTROLLED.CLOSE" });
      }
    },
    navigate: ({ node }) => queueMicrotask(() => node.click()),
  };
  const service = new VanillaMachine(adapted, () => props);
  const typeahead = service.service.refs.get("typeaheadState");
  // Zag owns the timer but exposes no text getter for Backspace.
  let typeaheadText = "";
  service.service.refs.set("typeaheadState", {
    ...typeahead,
    type(key) {
      const query = typeahead.type(key);
      if (query) {
        typeaheadText = query;
      }
      return query;
    },
  });
  const read = () => connect(service.service, menuPropNormalizer);
  // Zag caches resolved props by object identity.
  const updateProps = (dir: MenuProps["dir"], open = props.open) => {
    if (props.dir !== dir || props.open !== open) {
      props = { ...props, dir, open };
    }
  };
  const start = () => {
    updateProps(direction());
    inputCatalog = options.items?.();
    inputSelection = options.value?.();
    const unsubscribe = service.subscribe((state) => {
      notify();
      focusItem(state);
    });
    const syncOpen = (open: boolean) => {
      // The binding delivers tracked inputs independently of overlay notifications.
      updateProps(props.dir, open);
      service.send({
        type: open ? "CONTROLLED.OPEN" : "CONTROLLED.CLOSE",
        previousEvent: service.service.event,
      });
      if (open) {
        pointerHighlight = false;
      }
      // Pickers publish an empty catalog while closed. Let the next input update
      // initialize the highlight instead of queuing a clear behind it.
      if (open && inputCatalog?.length) {
        service.send({
          type: "HIGHLIGHTED.SET",
          value: resolveHighlight(inputCatalog, inputSelection),
        });
      }
    };
    const stopOpen = overlay.subscribe(syncOpen);
    service.start();
    syncOpen(overlay.open);
    if (parent) {
      read().setParent(parent);
      connect(parent, menuPropNormalizer).setChild(service.service);
    }
    return () => {
      unsubscribe();
      stopOpen();
      service.stop();
      service.service.refs.get("typeaheadState").reset();
      if (parent) {
        const children = { ...parent.refs.get("children") };
        delete children[overlay.id];
        parent.refs.set("children", children);
      }
    };
  };
  const updateInputs = (
    dir: "ltr" | "rtl",
    catalog: readonly MenuNavigationItem[] | undefined,
    selected: string | null | undefined,
  ) => {
    inputCatalog = catalog;
    inputSelection = selected;
    const api = read();
    if (props.dir !== dir) {
      updateProps(dir);
      notify();
    }
    if (!catalog) {
      return;
    }
    const next = resolveHighlight(catalog, selected, api.highlightedValue);
    if (api.highlightedValue !== next) {
      pointerHighlight = false;
      service.service.context.set("highlightedValue", next);
    }
    if (options.focus === "retain") {
      focusItem(service.service);
    }
  };
  const keydown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || !overlay.open) {
      return;
    }
    pointerHighlight = false;
    const editing =
      event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement;
    const fromButton =
      options.surface !== "listbox" &&
      event.target instanceof HTMLButtonElement &&
      event.target.matches(MENU_FORM_CONTROL_SELECTOR) &&
      !event.target.closest('[role^="menuitem"]');
    const type =
      event.key === "ArrowDown"
        ? fromButton
          ? "HOME"
          : "ARROW_DOWN"
        : event.key === "ArrowUp"
          ? fromButton
            ? "END"
            : "ARROW_UP"
          : event.key === "Home"
            ? "HOME"
            : event.key === "End"
              ? "END"
              : event.key === "Enter"
                ? "ENTER"
                : undefined;
    if (type && (!editing || !["Home", "End"].includes(event.key))) {
      focusFromKeyboard = true;
      service.send({ type });
      event.preventDefault();
      event.stopPropagation();
    } else if (!editing && event.key === "Backspace") {
      const state = service.service.refs.get("typeaheadState");
      const keys = state.typing() ? typeaheadText.slice(0, -1) : "";
      state.reset();
      const key = keys.at(-1);
      if (key) {
        for (const previousKey of keys.slice(0, -1)) {
          state.type(previousKey);
        }
        service.send({ type: "TYPEAHEAD", key });
      }
      event.preventDefault();
      event.stopPropagation();
    } else if (
      !editing &&
      event.key.length === 1 &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      focusFromKeyboard = true;
      service.send({
        type:
          event.key === " " && !service.service.refs.get("typeaheadState").typing()
            ? "ENTER"
            : "TYPEAHEAD",
        key: event.key,
      });
      event.preventDefault();
      event.stopPropagation();
    }
  };
  return {
    service: service.service,
    read,
    start,
    updateInputs,
    keydown,
    pointerDelta(x) {
      const delta = lastPointerX === undefined ? 0 : x - lastPointerX;
      lastPointerX = x;
      return delta;
    },
    item(
      api: Api,
      value: string,
      disabled = false,
      type?: "checkbox" | "radio",
      checked = false,
      label = value,
    ) {
      const result = type
        ? api.getOptionItemProps({
            value,
            valueText: label,
            type,
            checked,
            disabled,
            closeOnSelect: false,
          })
        : api.getItemProps({ value, valueText: label, disabled, closeOnSelect: false });
      return {
        ...result,
        onPointerMove: (event: PointerEvent) => {
          if (event.clientX === lastPointerX && event.clientY === lastPointerY) {
            return;
          }
          focusFromKeyboard = false;
          pointerHighlight = true;
          result.onPointerMove?.(event);
        },
        tabIndex: options.focus !== "retain" && api.highlightedValue === value ? 0 : -1,
      };
    },
    trigger(parentBinding?: MenuRuntime, disabled = false) {
      const api = read();
      const result = parentBinding
        ? parentBinding.read().getTriggerItemProps(api)
        : api.getTriggerProps();
      return {
        ...result,
        "aria-disabled": disabled ? "true" : undefined,
        "data-disabled": disabled ? "" : undefined,
        onPointerDown: (event: PointerEvent) => {
          if (!disabled) {
            result.onPointerDown?.(event);
            preventMenuTriggerPointerFocus(event);
          }
        },
        onClick: (event: MouseEvent) => {
          if (disabled) {
            return;
          }
          focusFromKeyboard = event.detail === 0 || options.pointerFocus?.() !== "trigger";
          if (!focusFromKeyboard && overlay.trigger) {
            focusProgrammatically(overlay.trigger, { preventScroll: true });
          }
          if (parentBinding && !event.defaultPrevented) {
            api.setOpen(true);
          } else {
            result.onClick?.(event);
          }
        },
        onKeyDown: (e: KeyboardEvent) => {
          if (disabled || e.key === "Escape") {
            return;
          }
          if (parentBinding && ["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
            return;
          }
          focusFromKeyboard = true;
          result.onKeyDown?.(e);
        },
        onPointerMove: (event: PointerEvent) => {
          const trigger = overlay.trigger;
          if (disabled || !parentBinding || !trigger || event.pointerType !== "mouse") {
            return;
          }
          focusFromKeyboard = false;
          const target = event.currentTarget;
          const point = { x: event.clientX, y: event.clientY };
          const deltaX = parentBinding.pointerDelta(point.x);
          const protectedTravel =
            parent &&
            Object.values(parent.refs.get("children")).some((child) => {
              const polygon = child.context.get("intentPolygon");
              return (
                child.scope.id !== overlay.id &&
                child.state.hasTag("open") &&
                (child.context.get("currentPlacement")?.startsWith("left")
                  ? deltaX < 0
                  : deltaX > 0) &&
                polygon &&
                isPointInPolygon(polygon, point)
              );
            });
          if (parent && !protectedTravel) {
            parent.refs.set("pointerRoutingLocked", false);
            parent.context.set("pointerRoutingMode", "interactive");
          }
          const item = parentBinding.read().getItemProps({ value: trigger.id });
          item.onPointerMove?.(event);
          queueMicrotask(() => {
            service.send({ type: "TRIGGER_POINTERMOVE", target, point });
          });
        },
      };
    },
    content() {
      const result = read().getContentProps();
      const {
        hidden: _hidden,
        tabIndex: _tabIndex,
        style: _style,
        "aria-activedescendant": _active,
        ...rest
      } = result;
      return {
        ...rest,
        tabIndex: -1,
        onPointerMove: (event: PointerEvent) => {
          lastPointerX = event.clientX;
          lastPointerY = event.clientY;
        },
        onKeyDown: (e: KeyboardEvent) => {
          const target = e.target;
          if (
            e.defaultPrevented ||
            e.isComposing ||
            !(target instanceof HTMLElement) ||
            !ownsTarget(target)
          ) {
            return;
          }
          if (options.surface === "listbox") {
            keydown(e);
            return;
          }
          if (e.key === "Escape") {
            if (![...overlay.children].some((child) => child.open)) {
              overlay.keydown(e);
            }
            return;
          }
          if (
            target.matches("input[data-search]") &&
            (e.key === "ArrowDown" || e.key === "Enter")
          ) {
            const first = items().find(
              (item) =>
                !item.matches(":disabled") &&
                item.getAttribute("aria-disabled") !== "true" &&
                Boolean(target.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING),
            );
            e.preventDefault();
            first?.focus({ preventScroll: true });
            return;
          }
          if (
            target instanceof HTMLButtonElement &&
            target.matches(MENU_FORM_CONTROL_SELECTOR) &&
            (e.key === "ArrowDown" || e.key === "ArrowUp")
          ) {
            keydown(e);
            return;
          }
          if (e.key === "Tab" || target.matches(MENU_FORM_CONTROL_SELECTOR)) {
            return;
          }
          focusFromKeyboard = true;
          pointerHighlight = false;
          const value = target.dataset.value;
          if (value && value !== read().highlightedValue) {
            read().setHighlightedValue(value);
          }
          result.onKeyDown?.(e);
          focusItem(service.service);
        },
      };
    },
  };
}

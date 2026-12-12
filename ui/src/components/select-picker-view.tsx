import type { JSX } from "@solidjs/web";
import {
  For,
  type Accessor,
  Show,
  createMemo,
  createSignal,
  createStore,
  latest,
  lazy,
  onSettled,
  untrack,
} from "solid-js";
import { keyboardHints } from "../lib/keyboard-hints.ts";
import { acquireNativeOverlaySurface } from "../lib/native-overlay-occlusion.ts";
import { t } from "../lib/reactive/i18n.ts";
import { createAnchoredOverlay } from "../lib/reactive/overlay-anchor.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { createScrollPosition, createScrollStateRef } from "../lib/reactive/scroll-state.ts";
import { nativeListener } from "../lib/solid-native-listener.ts";
import type { OverlayPlacement } from "./overlay-anchor.ts";
import { createOverlay } from "./overlay-lifecycle.ts";
import type { OverlayNativeAdapter } from "./overlay-types.ts";
import PickerPhoneSheetChrome from "./select-picker-phone-sheet.tsx";
import { PickerOptionContent, PickerTriggerContent } from "./select-picker-presentation.tsx";
import { pickerSearchInputProps } from "./select-picker-search.ts";
import type { PickerOption, PickerParams, PickerGroup } from "./select-picker-types.ts";
import type { PickerWindowRow } from "./select-picker-window.tsx";
import { HeaderSearch } from "./solid/header-search.tsx";
import { IconButton } from "./solid/icon-button.tsx";
import { Icon } from "./solid/icon.tsx";
import { useMenuMachine } from "./solid/menu-machine.ts";
import { MenuNavigationError } from "./solid/menu-navigation-error.tsx";
import { useOverlayControl } from "./solid/overlay-control.ts";
import { createPhoneSheetLayout } from "./solid/phone-sheet-layout.ts";
import "./solid/overlay.css";

type Section<Option> = { group?: PickerGroup; options: Option[]; expanded: boolean };
const PickerWindow = lazy(() => import("./select-picker-window.tsx"));
let nextId = 0;
const sheetAdapter: OverlayNativeAdapter = {
  isOpen: (surface) => !surface.hidden,
  show: (surface) => {
    surface.hidden = false;
  },
  hide: (surface) => {
    surface.hidden = true;
  },
};
const normalizeSearch = (value: string) => value.toLocaleLowerCase().normalize("NFC");

export function PickerContent<Option extends PickerOption>(props: {
  params: PickerParams<Option>;
  host: HTMLElement;
  renderers?: {
    trigger?: (attributes: Accessor<JSX.ButtonHTMLAttributes<HTMLButtonElement>>) => JSX.Element;
    option?: (
      attributes: Accessor<JSX.HTMLAttributes<HTMLDivElement>>,
      option: Accessor<Option>,
    ) => JSX.Element;
    menuClass?: JSX.ClassValue;
    header?: JSX.Element;
  };
}) {
  const id = `openclaw-picker-${++nextId}`;
  const contentId = `${id}-content`;
  const triggerId = () => props.params.id ?? `${id}-trigger`;
  let trigger!: HTMLButtonElement;
  let surface!: HTMLDivElement;
  let list!: HTMLDivElement;
  let input: HTMLInputElement | undefined;
  let back: HTMLButtonElement | undefined;
  const optionElements = new Map<string, HTMLDivElement>();
  const groupButtons = new Set<HTMLButtonElement>();
  const groupButtonRef = () => {
    let button!: HTMLButtonElement;
    onSettled(() => {
      groupButtons.add(button);
      return () => groupButtons.delete(button);
    });
    return (element: HTMLButtonElement) => (button = element);
  };
  const focusElements = () => [
    trigger,
    ...(back ? [back] : []),
    ...(input ? [input] : []),
    list,
    ...groupButtons,
    ...optionElements.values(),
  ];
  onSettled(() => {
    props.params.focusRef?.({ trigger, elements: focusElements });
  });
  let sheetScroll: { root: Element; top: number } | undefined;
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let hoverOpened = false;
  // A row the pointer highlights is already where the user is looking. Revealing
  // it would scroll a clipped edge row against an in-progress wheel or trackpad scroll.
  let pointerHighlight = false;
  // The menu's pointer handler can publish selection before the following mouse event.
  const markPointerHighlight = () => (pointerHighlight = true);
  const pointerHighlightRef = nativeListener("pointermove", markPointerHighlight, true);
  const [searching, setSearching] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [keyboard, setKeyboard] = createSignal(false);
  const [collapsed, setCollapsed] = createStore<string[]>([]);
  const direction = () => (getComputedStyle(props.host).direction === "rtl" ? "rtl" : "ltr");
  const resolvePlacement = (
    placement: PickerParams<Option>["placement"],
    variant: PickerParams<Option>["variant"],
  ): OverlayPlacement =>
    variant === "submenu"
      ? direction() === "rtl"
        ? "left-start"
        : "right-start"
      : `${placement ?? "bottom"}-start`;
  const options = createMemo((): readonly Option[] => {
    const { value, options: configuredOptions } = props.params;
    if (
      value === null ||
      value === "" ||
      configuredOptions.some((option) => option.value === value)
    ) {
      return configuredOptions;
    }
    // SAFETY: Unknown selected references use only the base option fields, as before migration.
    return [...configuredOptions, { value, label: value } as Option];
  });
  const catalog = createMemo(
    () => options().map((option) => ({ option, group: props.params.groupBy?.(option) })),
    { lazy: true },
  );
  const searchText = createMemo(
    () =>
      catalog().map(({ option, group }) =>
        normalizeSearch([option.label, option.value, option.description, group?.label].join(" ")),
      ),
    { lazy: true },
  );
  const sections = createMemo(
    () => {
      const search = normalizeSearch(query().trim());
      const terms = search ? search.split(/\s+/u) : [];
      const text = search ? searchText() : undefined;
      const ungrouped: Section<Option> = { options: [], expanded: true };
      const groups = new Map<string, Section<Option>>();
      for (const [index, { option, group }] of catalog().entries()) {
        if (text && !terms.every((term) => text[index]!.includes(term))) {
          continue;
        }
        if (!group) {
          ungrouped.options.push(option);
          continue;
        }
        let section = groups.get(group.id);
        if (!section) {
          section = {
            group,
            options: [],
            expanded: Boolean(search) || !collapsed.includes(group.id),
          };
          groups.set(group.id, section);
        }
        section.options.push(option);
      }
      return [ungrouped, ...groups.values()].map((section, position) =>
        Object.assign(section, { position }),
      );
    },
    { lazy: true },
  );
  const rows = createMemo(
    () => sections().flatMap((section) => (section.expanded ? section.options : [])),
    {
      lazy: true,
      // A search edit that keeps the same choices must not restart row measurement.
      // A revived lazy memo can have no previous value after reconnect.
      equals: (a, b) => a?.length === b.length && a.every((option, index) => option === b[index]),
    },
  );
  const selected = createMemo(() =>
    options().find((option) => option.value === props.params.value),
  );
  const optionId = (value: string) => `${id}:${value}`;
  const phoneLayout = createPhoneSheetLayout();
  const wantsPhoneSheet = () =>
    phoneLayout() &&
    !props.params.sheet &&
    props.params.variant !== "submenu" &&
    (props.params.phoneSheet ?? options().length > 8);
  const phoneSheet = () => opened() && wantsPhoneSheet();
  // Native presentation mode belongs to this mounted overlay lifetime.
  const initialSheet = untrack(() => props.params.sheet);
  const overlay = createOverlay(id, undefined, {
    native: initialSheet ? sheetAdapter : undefined,
    exclusiveGroup: "menu",
    isValid: () => !props.params.disabled,
    acquireOcclusion: acquireNativeOverlaySurface,
    onInitialFocus(intent) {
      // Touch sheets leave the on-screen keyboard down until the field is tapped.
      const target =
        props.params.sheet && !keyboard()
          ? back
          : searching() && !wantsPhoneSheet() && keyboardHints.visible()
            ? input
            : list;
      if (
        intent === "last" &&
        !rows().some((option) => option.value === props.params.value && !option.disabled)
      ) {
        menu.setHighlightedValue(rows().findLast((option) => !option.disabled)?.value ?? null);
      }
      target?.focus({ preventScroll: true });
    },
  });
  const acceptedOpen = projectOwner(overlay, (owner) => owner.open, Object.is).read;
  // Native admission must paint even while an unrelated settings action is pending.
  const opened = () => latest(acceptedOpen);
  const renderWindowSizer = createMemo(() => props.params.windowed);
  const canWindow = createMemo(
    () =>
      Boolean(renderWindowSizer()) &&
      !props.params.groupBy &&
      Boolean(props.params.searchable) &&
      options().length > 100,
  );
  const windowSizer = createMemo(
    () => (opened() && canWindow() ? renderWindowSizer()?.(rows()) : undefined),
    { lazy: true },
  );
  const windowed = () => windowSizer() !== undefined;
  const control = useOverlayControl(overlay, undefined, {
    get disabled() {
      return props.params.disabled;
    },
  });
  const anchor = createAnchoredOverlay(
    overlay,
    () => trigger,
    () => {
      const { placement, variant } = props.params;
      return { placement: () => resolvePlacement(placement, variant) };
    },
    { anchored: !initialSheet, paused: () => !overlay.open },
  );
  onSettled(() => overlay.bindSurface(surface));
  // The menu refreshes direction on accepted open; closed pickers need no style read.
  const menuDirection: typeof direction = () => (overlay.open ? direction() : "ltr");
  const menu = useMenuMachine(overlay, menuDirection, commit, undefined, {
    ids: { content: contentId, trigger: triggerId },
    surface: "listbox",
    focus: "retain",
    reveal: "caller",
    virtualized: canWindow,
    items: () => {
      opened();
      // Native opening asks for its initial highlight before Solid publishes open.
      return overlay.open ? rows() : [];
    },
    value: () => props.params.value,
  });
  const active = createMemo(() => menu.highlightedValue());
  const controls = () =>
    opened() && props.params.groupBy
      ? sections()
          .map((_, index) => `${id}-group-${index}`)
          .join(" ")
      : id;
  function commit(value: string) {
    const option = rows().find((row) => row.value === value);
    if (!overlay.open || props.params.disabled || !option || option.disabled) {
      return;
    }
    overlay.request(false, "return");
    if (props.params.onChangeTarget) {
      props.params.onChangeTarget(value, props.host);
    } else {
      props.params.onChange(value);
    }
  }
  function open(last = false, focus = true, initialKey?: string) {
    if (props.params.disabled || overlay.open) {
      return;
    }
    setSearching(
      props.params.searchable === "always" ||
        Boolean(props.params.searchable && (props.params.groupBy || options().length > 8)),
    );
    queueMicrotask(() => {
      if (!props.host.isConnected) {
        return;
      }
      if (!initialSheet) {
        anchor.update(trigger, resolvePlacement(props.params.placement, props.params.variant));
      }
      if (!overlay.request(true, focus ? (last ? "last" : "first") : "none")) {
        return;
      }
      if (initialKey) {
        queueMicrotask(() => {
          if (searching()) {
            setQuery(initialKey);
          } else {
            menu.typeahead(initialKey);
          }
        });
      }
    });
  }

  function scrollFade() {
    if (!overlay.open) {
      return;
    }
    list.toggleAttribute("data-fade-start", list.scrollTop > 0);
    list.toggleAttribute(
      "data-fade-end",
      list.scrollTop + list.clientHeight < list.scrollHeight - 1,
    );
  }
  const scrollRef = createScrollStateRef(scrollFade, {
    presented: opened,
    content: () => (opened() ? rows() : undefined),
  });
  function handleKeydown(event: KeyboardEvent) {
    if (event.isComposing || props.params.disabled) {
      return;
    }
    pointerHighlight = false;
    const editing = event.target instanceof HTMLInputElement;
    if (!editing || event.key.startsWith("Arrow")) {
      setKeyboard(true);
    }
    const forward =
      props.params.variant === "submenu" && direction() === "rtl" ? "ArrowLeft" : "ArrowRight";
    if (!overlay.open) {
      const printable = event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
      if (
        ["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key) ||
        (props.params.variant === "submenu" && event.key === forward) ||
        printable
      ) {
        event.preventDefault();
        event.stopPropagation();
        open(event.key === "ArrowUp", true, printable && event.key !== " " ? event.key : undefined);
      }
      return;
    }
    if (event.key === "Escape") {
      overlay.keydown(event);
      return;
    }
    if (event.key === "Tab" && !props.params.groupBy) {
      overlay.request(false, "return");
      return;
    }
    if (
      props.params.variant === "submenu" &&
      !editing &&
      event.key === (forward === "ArrowLeft" ? "ArrowRight" : "ArrowLeft")
    ) {
      event.preventDefault();
      event.stopPropagation();
      overlay.request(false, "return");
      return;
    }
    if (
      event.target instanceof Element &&
      event.target.closest(
        ".picker-select__back, .picker-select__group-toggle, .header-search__clear",
      ) &&
      !event.key.startsWith("Arrow")
    ) {
      return;
    }
    if (event.key !== "Escape") {
      event.stopPropagation();
    }
    menu.keydown(event);
  }
  function hover(event: PointerEvent) {
    if (props.params.variant !== "submenu" || props.params.sheet || event.pointerType !== "mouse") {
      return;
    }
    clearTimeout(hoverTimer);
    const enter = event.type === "pointerenter";
    if (enter === overlay.open) {
      return;
    }
    hoverTimer = setTimeout(
      () => {
        if (enter) {
          setKeyboard(false);
          hoverOpened = true;
          open(false, false);
        } else {
          overlay.request(false, overlay.containsFocus() ? "return" : "none");
        }
      },
      enter ? 200 : 100,
    );
  }
  createScrollPosition(
    () => {
      const staticHighlighted = active();
      return {
        reveal:
          opened() && !windowed()
            ? {
                identity: [opened(), staticHighlighted, query(), rows()],
                target: () =>
                  overlay.open && !pointerHighlight
                    ? optionElements.get(staticHighlighted ?? "")
                    : undefined,
              }
            : undefined,
      };
    },
    { region: () => list, revealTiming: "animation-frame" },
  );
  function toggle() {
    clearTimeout(hoverTimer);
    setKeyboard(false);
    if (!overlay.open) {
      open();
    } else if (hoverOpened) {
      hoverOpened = false;
    } else {
      overlay.request(false);
    }
  }
  function onOpenChange(next: boolean) {
    if (next) {
      pointerHighlight = false;
      props.params.onOpen?.();
      const root = surface.offsetParent;
      if (props.params.sheet && root) {
        sheetScroll = { root, top: root.scrollTop };
        root.scrollTop = 0;
      }
    } else {
      setQuery("");
      setSearching(false);
      setCollapsed(() => []);
      hoverOpened = false;
      if (sheetScroll) {
        sheetScroll.root.scrollTop = sheetScroll.top;
        sheetScroll = undefined;
      }
    }
  }
  onSettled(() => {
    const disconnectAnchor = anchor.connect();
    const stop = control.connect(() => {}, onOpenChange);
    const interactionRef = props.params.interactionRef;
    interactionRef?.({
      get trigger() {
        return trigger;
      },
      get surface() {
        return surface;
      },
      open: opened,
      toggle,
    });
    return () => {
      interactionRef?.(undefined);
      clearTimeout(hoverTimer);
      stop();
      disconnectAnchor();
    };
  });
  const OptionRow = (row: {
    option: () => Option;
    grouped: boolean;
    virtual?: PickerWindowRow<Option>;
    measure?: (element: HTMLDivElement | null) => void;
  }) => {
    const itemRef = menu.itemRef();
    let element: HTMLDivElement;
    onSettled(() => {
      // The parent For keeps this registration's value for the row's lifetime.
      const value = row.option().value;
      optionElements.set(value, element);
      row.measure?.(element);
      return () => {
        row.measure?.(null);
        if (optionElements.get(value) === element) {
          optionElements.delete(value);
        }
      };
    });
    const attributes = (): JSX.HTMLAttributes<HTMLDivElement> => ({
      ref: [itemRef, (node) => (element = node)],
      ...menu.item(row.option().value, row.option().disabled, undefined, false, row.option().label),
      class: ["picker-select__option", { "picker-select__option--windowed": Boolean(row.virtual) }],
      "data-index": row.virtual?.index,
      style: row.virtual ? { transform: `translateY(${row.virtual.start}px)` } : undefined,
      "aria-posinset": row.virtual ? row.virtual.index + 1 : undefined,
      "aria-setsize": row.virtual?.count,
      role: "option",
      id: optionId(row.option().value),
      "data-value": row.option().value,
      title: props.params.showOptionTooltips === false ? undefined : row.option().value,
      "aria-selected": row.option().value === props.params.value ? "true" : "false",
      "aria-disabled": row.option().disabled ? "true" : "false",
      "data-active": row.option().value === active() ? "" : undefined,
      onMouseDown: (event) => event.preventDefault(),
      onMouseMove: () => {
        setKeyboard(false);
        markPointerHighlight();
        if (!row.option().disabled) {
          menu.setHighlightedValue(row.option().value);
        }
      },
      onClick: (event) => {
        // A value choice must not also activate an enclosing label's trigger.
        event.preventDefault();
        commit(row.option().value);
      },
    });
    return (
      <Show
        when={props.renderers?.option}
        fallback={<PickerOptionContent attributes={attributes} row={row} params={props.params} />}
      >
        {(render) => <>{render()(attributes, row.option)}</>}
      </Show>
    );
  };
  const triggerAttributes = (): JSX.ButtonHTMLAttributes<HTMLButtonElement> => ({
    ref: (element) => (trigger = element),
    onKeyDown: handleKeydown,
    "data-menu-trigger": id,
    id: triggerId(),
    class: "picker-select__trigger",
    type: "button",
    "aria-label": selected()
      ? `${props.params.label}: ${[selected()?.label, props.params.showSelectedDescription && selected()?.description].filter(Boolean).join(" · ")}`
      : props.params.label,
    "aria-haspopup": "listbox",
    "aria-expanded": opened() ? "true" : "false",
    "aria-controls": controls(),
    "aria-invalid": props.params.invalid ? "true" : undefined,
    "aria-describedby": props.params.describedBy,
    title: props.params.title,
    disabled: props.params.disabled,
    onClick: toggle,
  });
  return (
    <div onPointerEnter={hover} onPointerLeave={hover} data-keyboard={keyboard() ? "" : undefined}>
      <Show
        when={props.renderers?.trigger}
        fallback={
          <PickerTriggerContent
            attributes={triggerAttributes}
            selected={selected}
            params={props.params}
          />
        }
      >
        {(render) => <>{render()(triggerAttributes)}</>}
      </Show>
      <div
        {...menu.content()}
        onKeyDown={handleKeydown}
        role={undefined}
        aria-label={undefined}
        aria-labelledby={undefined}
        ref={(element) => (surface = element)}
        id={contentId}
        class={[
          "picker-select__menu",
          props.renderers?.menuClass,
          {
            "oc-overlay": !props.params.sheet,
            "picker-select__menu--grouped": Boolean(props.params.groupBy),
            "picker-select__menu--phone-sheet": phoneSheet(),
          },
        ]}
        popover={props.params.sheet ? undefined : "manual"}
        hidden={props.params.sheet ? true : undefined}
      >
        <Show when={phoneSheet()}>
          <PickerPhoneSheetChrome
            surface={() => surface}
            dismiss={() => overlay.request(false, "return")}
          />
        </Show>
        <MenuNavigationError binding={menu} />
        <Show when={!searching()}>{props.renderers?.header}</Show>
        <Show when={props.params.sheet || phoneSheet()}>
          <div class="picker-select__page-header">
            <Show when={props.params.sheet}>
              <IconButton
                icon="chevronLeft"
                tooltip={false}
                ref={(element) => (back = element)}
                class="picker-select__back"
                label={t("common.back")}
                onClick={() => overlay.request(false, "return")}
              />
            </Show>
            <span>{props.params.label}</span>
          </div>
        </Show>
        <Show when={searching()}>
          <HeaderSearch
            label={t("common.search")}
            placeholder={props.params.searchPlaceholder ?? t("common.search")}
            inputClass="picker-select__search"
            inputProps={pickerSearchInputProps({
              controls: controls(),
              invalid: props.params.invalid,
              describedBy: props.params.describedBy,
              active: active() !== null ? optionId(active()!) : undefined,
            })}
            query={query()}
            inputRef={(element) => (input = element)}
            onQueryChange={setQuery}
          />
        </Show>
        {windowSizer()}
        <div
          ref={[(element) => (list = element), scrollRef, pointerHighlightRef]}
          class="picker-select__options"
          // A late initial highlight must not undo scrolling while navigation loads.
          onScroll={markPointerHighlight}
          role={props.params.groupBy ? undefined : "listbox"}
          id={props.params.groupBy ? undefined : id}
          aria-label={props.params.groupBy ? undefined : props.params.label}
          data-picker-focus={!searching() ? "" : undefined}
          tabindex={searching() ? -1 : 0}
          aria-activedescendant={opened() && active() !== null ? optionId(active()!) : undefined}
        >
          <Show
            when={opened() && windowed()}
            fallback={
              <For each={opened() ? sections() : []} keyed={(section) => section.position}>
                {(section, index) => (
                  <Show
                    when={section().group}
                    fallback={
                      <div
                        id={props.params.groupBy ? `${id}-group-${index()}` : undefined}
                        role={props.params.groupBy ? "listbox" : undefined}
                        aria-label={props.params.groupBy ? props.params.label : undefined}
                      >
                        <For each={section().options} keyed={(option) => option.value}>
                          {(option) => <OptionRow option={option} grouped={false} />}
                        </For>
                      </div>
                    }
                  >
                    {(group) => (
                      <div class="picker-select__group" role="group" aria-label={group().label}>
                        <button
                          ref={groupButtonRef()}
                          class="picker-select__group-toggle"
                          type="button"
                          tabindex={opened() ? 0 : -1}
                          aria-expanded={section().expanded ? "true" : "false"}
                          aria-controls={`${id}-group-${index()}`}
                          disabled={Boolean(query().trim())}
                          onClick={() =>
                            setCollapsed((draft) => {
                              const collapsedIndex = draft.indexOf(group().id);
                              if (collapsedIndex !== -1) {
                                draft.splice(collapsedIndex, 1);
                              } else {
                                draft.push(group().id);
                              }
                            })
                          }
                        >
                          {group().leading}
                          <span class="picker-select__group-label">{group().label}</span>
                          <span>{section().options.length}</span>
                          <span class="picker-select__chevron" aria-hidden="true">
                            <Icon name="chevronDown" />
                          </span>
                        </button>
                        <div
                          id={`${id}-group-${index()}`}
                          class="picker-select__group-options"
                          role="listbox"
                          aria-label={group().label}
                        >
                          <Show when={section().expanded}>
                            <For each={section().options} keyed={(option) => option.value}>
                              {(option) => <OptionRow option={option} grouped />}
                            </For>
                          </Show>
                        </div>
                      </div>
                    )}
                  </Show>
                )}
              </For>
            }
          >
            <PickerWindow
              options={rows()}
              active={active()}
              viewport={() => list}
              target={() => optionElements.get(menu.highlightedValueNow() ?? "")}
              pointerHighlight={() => pointerHighlight}
              renderRow={(entry, measure) => (
                <OptionRow
                  option={() => entry().option}
                  grouped={false}
                  virtual={entry()}
                  measure={measure}
                />
              )}
            />
          </Show>
        </div>
        <div
          class="picker-select__empty"
          role="status"
          hidden={!opened() || sections().some((section) => section.options.length > 0)}
        >
          {t("common.pickerNoMatches")}
        </div>
      </div>
    </div>
  );
}

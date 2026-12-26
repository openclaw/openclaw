import {
  type Component,
  type Focusable,
  fuzzyFilter,
  matchesKey,
  type SelectItem,
  SelectList,
  type SelectListTheme,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import chalk from "chalk";
import { sanitizeRenderableLine } from "../tui-formatters.js";
import { stableWindowStart } from "./list-window.js";
import { renderScreenReaderOption, SelectListInput } from "./select-list-input.js";

export interface FilterableSelectItem extends SelectItem {
  searchText?: string;
}

interface FilterableSelectListTheme extends SelectListTheme {
  filterLabel: (text: string) => string;
}

export class FilterableSelectList extends SelectListInput implements Component, Focusable {
  private visibleItems: FilterableSelectItem[] = [];
  private windowStart?: number;
  private selectList?: SelectList;
  private allItems: Array<{ item: FilterableSelectItem; searchText: string }> = [];

  onSelect?: (item: SelectItem) => void;
  onCancel?: () => void;

  constructor(
    private readonly maxVisible: number,
    private readonly theme: FilterableSelectListTheme,
    screenReaderRows?: () => number,
  ) {
    super(screenReaderRows);
    this.input.onEscape = () => {
      if (this.input.getValue()) {
        this.input.setValue("");
      } else {
        this.onCancel?.();
      }
    };
  }

  setItems(items: FilterableSelectItem[]): void {
    this.allItems = items.map((item) => ({
      searchText: [item.label, item.description, item.searchText]
        .filter(Boolean)
        .join(" ")
        .normalize("NFC"),
      item: {
        ...item,
        label:
          sanitizeRenderableLine(item.label || item.value, this.screenReader) ||
          sanitizeRenderableLine(item.value, this.screenReader) ||
          "(unnamed)",
        description: sanitizeRenderableLine(item.description ?? "", this.screenReader),
      },
    }));
    this.updateFilter();
  }

  private updateFilter(): void {
    const query = this.input.getValue().normalize("NFC");
    const items = fuzzyFilter(this.allItems, query, (entry) => entry.searchText);
    this.visibleItems = items.map((entry) => entry.item);
    this.windowStart = undefined;
    this.selectList = new SelectList(this.visibleItems, this.maxVisible, this.theme);
  }

  override invalidate(): void {
    super.invalidate();
    this.selectList?.invalidate();
  }

  render(width: number): string[] {
    const safeWidth = Math.max(0, width);
    const header = [
      this.renderInput(safeWidth, this.theme.filterLabel("Filter: ")),
      ...(this.screenReader ? [] : [chalk.dim("─".repeat(safeWidth))]),
    ];
    const size = this.fitOptionWindow(header, this.maxVisible);
    const selected = this.screenReader && this.selectList?.getSelectedItem();
    let rows: string[];
    if (selected) {
      const selectedIndex = this.visibleItems.indexOf(selected);
      const start = stableWindowStart(
        this.windowStart,
        selectedIndex,
        this.visibleItems.length,
        size,
      );
      this.windowStart = start;
      rows = this.visibleItems
        .slice(start, start + size)
        .map((item, offset) =>
          renderScreenReaderOption(
            safeWidth,
            item === selected,
            start + offset + 1,
            item.label,
            item.description,
          ),
        );
    } else {
      rows = this.selectList?.render(safeWidth) ?? [this.theme.noMatch("Loading sessions...")];
    }
    return [...header, ...rows.map((line) => truncateToWidth(line, safeWidth, ""))];
  }

  handleInput(keyData: string): void {
    if (matchesKey(keyData, "up") || matchesKey(keyData, "ctrl+p")) {
      this.selectList?.handleInput("\x1b[A");
      return;
    }

    if (matchesKey(keyData, "down") || matchesKey(keyData, "ctrl+n")) {
      this.selectList?.handleInput("\x1b[B");
      return;
    }

    if (matchesKey(keyData, "enter")) {
      const selected = this.selectList?.getSelectedItem();
      if (selected) {
        this.onSelect?.(selected);
      }
      return;
    }

    if (this.updateInput(keyData) && this.selectList) {
      this.updateFilter();
    }
  }
}

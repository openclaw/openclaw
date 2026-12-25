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
import { SelectListInput } from "./select-list-input.js";

export interface FilterableSelectItem extends SelectItem {
  searchText?: string;
}

interface FilterableSelectListTheme extends SelectListTheme {
  filterLabel: (text: string) => string;
}

export class FilterableSelectList extends SelectListInput implements Component, Focusable {
  stableWindow = false;
  private visibleItems: FilterableSelectItem[] = [];
  private windowStart?: number;
  private selectList?: SelectList;
  private allItems: Array<{ item: FilterableSelectItem; searchText: string }> = [];

  onSelect?: (item: SelectItem) => void;
  onCancel?: () => void;

  constructor(
    private readonly maxVisible: number,
    private readonly theme: FilterableSelectListTheme,
  ) {
    super();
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
          sanitizeRenderableLine(item.label || item.value) ||
          sanitizeRenderableLine(item.value) ||
          "(unnamed)",
        description: sanitizeRenderableLine(item.description ?? ""),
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
    let list = this.selectList;
    const selected = this.stableWindow && list?.getSelectedItem();
    if (selected) {
      const selectedIndex = this.visibleItems.indexOf(selected);
      const start = stableWindowStart(
        this.windowStart,
        selectedIndex,
        this.visibleItems.length,
        this.maxVisible,
      );
      this.windowStart = start;
      const window = this.visibleItems.slice(start, start + this.maxVisible);
      list = new SelectList(window, Math.max(1, window.length), this.theme);
      list.setSelectedIndex(selectedIndex - start);
    }
    const rows = list?.render(safeWidth) ?? [this.theme.noMatch("Loading sessions...")];
    return [
      this.renderInput(safeWidth, this.theme.filterLabel("Filter: ")),
      ...(this.stableWindow ? [] : [chalk.dim("─".repeat(safeWidth))]),
      ...rows.map((line) => truncateToWidth(line, safeWidth, "")),
    ];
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

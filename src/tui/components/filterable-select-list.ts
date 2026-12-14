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
import { SelectListInput } from "./select-list-input.js";

export interface FilterableSelectItem extends SelectItem {
  searchText?: string;
}

interface FilterableSelectListTheme extends SelectListTheme {
  filterLabel: (text: string) => string;
}

export class FilterableSelectList extends SelectListInput implements Component, Focusable {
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
    this.selectList = new SelectList(
      items.map((entry) => entry.item),
      this.maxVisible,
      this.theme,
    );
  }

  override invalidate(): void {
    super.invalidate();
    this.selectList?.invalidate();
  }

  render(width: number): string[] {
    const safeWidth = Math.max(0, width);
    const rows = this.selectList?.render(safeWidth) ?? [this.theme.noMatch("Loading sessions...")];
    return [
      this.renderInput(safeWidth, this.theme.filterLabel("Filter: ")),
      chalk.dim("─".repeat(safeWidth)),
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

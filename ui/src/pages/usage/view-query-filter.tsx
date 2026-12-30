import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { createMemo } from "solid-js";
import type { extractQueryTerms } from "../../../../src/shared/usage-query.js";
import type { OverlayPlacement } from "../../components/overlay-anchor.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { setQueryTokensForKey } from "./query.ts";
import { UsageValuePicker, type UsageValueOption } from "./view-value-picker.tsx";

export type UsageQueryFilterKey = "channel" | "provider" | "model" | "tool";

export function usageQueryFieldValues(
  terms: ReturnType<typeof extractQueryTerms>,
  filterKey: string,
): string[] {
  const normalized = normalizeLowercaseStringOrEmpty(filterKey);
  return terms
    .filter((term) => normalizeLowercaseStringOrEmpty(term.key ?? "") === normalized)
    .map((term) => term.value)
    .filter(Boolean);
}

function usageQueryFieldOptions(
  options: readonly string[],
  counts: Readonly<Record<string, number>> | undefined,
  selected: readonly string[],
): UsageValueOption[] {
  const known = new Set(options.map((value) => normalizeLowercaseStringOrEmpty(value)));
  return [
    ...options.map((value) => ({
      value,
      label: value,
      count: counts && Object.hasOwn(counts, value) ? counts[value] : undefined,
    })),
    ...selected
      .filter((value) => !known.has(normalizeLowercaseStringOrEmpty(value)))
      .map((value) => ({ value, label: value })),
  ];
}

function toggleUsageQueryValue(
  queryDraft: string,
  filterKey: string,
  selected: readonly string[],
  value: string,
): string {
  const normalized = normalizeLowercaseStringOrEmpty(value);
  return setQueryTokensForKey(
    queryDraft,
    filterKey,
    selected.some((entry) => normalizeLowercaseStringOrEmpty(entry) === normalized)
      ? selected.filter((entry) => normalizeLowercaseStringOrEmpty(entry) !== normalized)
      : [...selected, value],
  );
}

export function createUsageQueryField(source: {
  key: () => UsageQueryFilterKey;
  queryTerms: () => ReturnType<typeof extractQueryTerms>;
  options: () => readonly string[];
  counts: () => Readonly<Record<string, number>> | undefined;
  draft: () => string;
  callbacks: () => { onQueryDraftChange: (value: string) => void };
}) {
  const selected = createMemo(() => usageQueryFieldValues(source.queryTerms(), source.key()));
  const selectedSet = createMemo(
    () => new Set(selected().map((value) => normalizeLowercaseStringOrEmpty(value))),
  );
  const options = createMemo(() =>
    usageQueryFieldOptions(source.options(), source.counts(), selected()),
  );
  const isSelected = (value: string) => selectedSet().has(normalizeLowercaseStringOrEmpty(value));
  return {
    selected,
    multiple: true,
    options,
    isSelected,
    searchLabel: () => t(`usage.filters.search.${source.key()}`),
    onToggle: (value: string) =>
      source
        .callbacks()
        .onQueryDraftChange(toggleUsageQueryValue(source.draft(), source.key(), selected(), value)),
    onClear: () =>
      source.callbacks().onQueryDraftChange(setQueryTokensForKey(source.draft(), source.key(), [])),
    onSelectAll: (values: string[]) =>
      source
        .callbacks()
        .onQueryDraftChange(
          setQueryTokensForKey(source.draft(), source.key(), [
            ...selected(),
            ...values.filter((value) => !isSelected(value)),
          ]),
        ),
  };
}

export function UsageQueryFilter(props: {
  filterKey: UsageQueryFilterKey;
  label: string;
  options: string[] | undefined;
  counts?: Readonly<Record<string, number>>;
  queryDraft: string;
  queryTerms: ReturnType<typeof extractQueryTerms>;
  onQueryDraftChange: (value: string) => void;
  placement?: OverlayPlacement;
}) {
  const { selected, ...picker } = createUsageQueryField({
    key: () => props.filterKey,
    queryTerms: () => props.queryTerms,
    options: () => props.options ?? [],
    counts: () => props.counts,
    draft: () => props.queryDraft,
    callbacks: () => props,
  });
  return (
    <UsageValuePicker
      {...picker}
      id={props.filterKey}
      label={`${props.label} ${selected().length > 0 ? selected().length : t("usage.filters.all")}`}
      class="usage-filter-select"
      triggerClass="usage-filter-trigger"
      placement={props.placement ?? "bottom-start"}
      optionsReady={() => props.options !== undefined}
      trigger={
        <>
          <span>{props.label}</span>
          <span class="settings-count">
            {selected().length > 0 ? selected().length : t("usage.filters.all")}
          </span>
        </>
      }
    />
  );
}

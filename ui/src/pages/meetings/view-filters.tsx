import {
  normalizeNullableString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import { createMemo, onSettled, Show } from "solid-js";
import { Icon } from "../../components/solid/icon.tsx";
import { createPhoneSheetLayout, PhoneSheet } from "../../components/solid/phone-sheet.tsx";
import { Popover, type PopoverHandle } from "../../components/solid/popover.tsx";
import { SearchField } from "../../components/solid/search-field.tsx";
import { t } from "../../lib/reactive/i18n.ts";
import { liveValue } from "../../lib/reactive/live-value.ts";
import {
  isTranscriptQueryTooLong,
  TRANSCRIPT_ADVANCED_FILTER_KEYS,
  TRANSCRIPT_FILTER_KEYS,
  TRANSCRIPT_QUERY_LIMIT,
} from "./route-state.ts";
import type { TranscriptsViewProps } from "./view-types.ts";

function FilterField(
  props: TranscriptsViewProps & {
    name: string;
    label: string;
    type?: string;
    compact?: boolean;
    invalid?: boolean;
  },
) {
  let input!: HTMLInputElement;
  onSettled(() => (props.name === "query" ? props.onFocusTarget?.("search", input) : undefined));
  return (
    <Show
      when={props.compact}
      fallback={
        <label class="field">
          <span>{props.label}</span>
          <input
            name={props.name}
            type={props.type ?? "search"}
            aria-label={props.label}
            maxlength={TRANSCRIPT_QUERY_LIMIT}
            aria-invalid={props.invalid ? "true" : undefined}
            aria-describedby={props.invalid ? "transcript-query-length-error" : undefined}
            ref={[liveValue(() => props.drafts[props.name] ?? ""), (element) => (input = element)]}
            onInput={(event) => props.onDraft(props.name, event.currentTarget.value)}
          />
        </label>
      }
    >
      <SearchField
        class="transcripts-filters__search"
        label={props.label}
        query={props.drafts[props.name] ?? ""}
        inputProps={{
          name: props.name,
          "aria-invalid": props.invalid ? "true" : undefined,
          "aria-describedby": props.invalid ? "transcript-query-length-error" : undefined,
        }}
        inputRef={(element) => (input = element)}
        onQueryChange={(value) => props.onDraft(props.name, value)}
        onClear={() => input.form?.requestSubmit()}
      />
    </Show>
  );
}

function AdvancedFilterFields(props: TranscriptsViewProps & { hint: string }) {
  return (
    <>
      <div class="transcripts-filters__advanced">
        <FilterField {...props} name="providerId" label={t("transcripts.sourceFilter")} />
        <FilterField {...props} name="accountId" label={t("transcripts.accountFilter")} />
        <FilterField {...props} name="agentId" label={t("transcripts.agentFilter")} />
        <FilterField
          {...props}
          name="startedAfter"
          label={t("transcripts.afterFilter")}
          type="date"
        />
        <FilterField
          {...props}
          name="startedBefore"
          label={t("transcripts.beforeFilter")}
          type="date"
        />
      </div>
      <p class="transcripts-caption">{props.hint}</p>
    </>
  );
}

export function Filters(props: TranscriptsViewProps & { phone: boolean; queryTooLong: boolean }) {
  // Search plus one filter button at every width. The sheet stays inside the form, so its fields
  // submit with the search field.
  let popover: PopoverHandle | undefined;
  const phoneSheet = createPhoneSheetLayout();
  // A memo, so route updates that leave the filters alone don't rewrite a toggled disclosure.
  const advancedActive = createMemo(() =>
    TRANSCRIPT_ADVANCED_FILTER_KEYS.some((key) => new URLSearchParams(props.search).get(key)),
  );
  const clear = () => {
    popover?.hide();
    props.onNavigate(
      Object.fromEntries([...TRANSCRIPT_FILTER_KEYS, "cursor"].map((key) => [key, null])),
    );
  };
  const triggerClass = () => ["btn transcripts-filters__trigger", { active: advancedActive() }];
  const panel = () => (
    <div class="transcripts-filter-popover__panel">
      <AdvancedFilterFields
        {...props}
        hint={t(props.phone ? "transcripts.filterHintShort" : "transcripts.filterHint")}
      />
      <div class="transcripts-filter-popover__actions">
        <button type="button" class="btn" onClick={clear}>
          {t("transcripts.clearFilters")}
        </button>
        <button type="submit" class="btn primary">
          {t("transcripts.filter")}
        </button>
      </div>
    </div>
  );
  return (
    <form
      class="transcripts-filters"
      aria-label={t("transcripts.filters")}
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const query = readStringValue(data.get("query")) ?? "";
        if (isTranscriptQueryTooLong(query)) {
          props.onDraft("query", query);
          return;
        }
        const patch: Record<string, string | null> = { cursor: null, query: query || null };
        for (const key of TRANSCRIPT_ADVANCED_FILTER_KEYS) {
          patch[key] = normalizeNullableString(data.get(key));
        }
        popover?.hide();
        props.onNavigate(patch);
      }}
    >
      <FilterField
        {...props}
        name="query"
        invalid={props.queryTooLong}
        label={t("transcripts.titleFilter")}
        compact
      />
      <Show
        when={phoneSheet()}
        fallback={
          <Popover
            id="transcripts-filter-popover"
            triggerClass={triggerClass()}
            trigger={<Icon name="listFilter" />}
            triggerTitle={t("transcripts.advancedFilters")}
            ref={(handle) => {
              popover = handle;
            }}
            label={t("transcripts.advancedFilters")}
            class="transcripts-filter-popover oc-date-fields"
            placement="bottom-end"
            onOpenChange={(open) => {
              // Focus the surface, not the first field, so a tap doesn't raise the keyboard.
              if (open) {
                popover?.overlay.surface.focus({ preventScroll: true });
              }
            }}
          >
            {panel()}
          </Popover>
        }
      >
        <PhoneSheet
          id="transcripts-filter-popover"
          triggerClass={triggerClass()}
          trigger={<Icon name="listFilter" />}
          triggerTitle={t("transcripts.advancedFilters")}
          ref={(handle) => {
            popover = handle;
          }}
          label={t("transcripts.advancedFilters")}
          class="transcripts-filter-popover"
        >
          {panel()}
        </PhoneSheet>
      </Show>
    </form>
  );
}

import { usageModelGroup } from "../shared/usage-aggregates.js";
import { UsageMemoryLimitError } from "./session-cost-usage-expressions.js";
import { ROW, type createUsageOverviewBatchBuilder } from "./session-cost-usage-overview-batch.js";
import {
  addColumn,
  addMissing,
  addMissingTo,
  growColumns,
  growInt32,
  locateRows,
  NO_MISSING,
  quarterColumn,
  readColumn,
  readMissing,
  scratch,
  valueAt,
} from "./session-cost-usage-quarters-columns.js";
import {
  COST,
  MESSAGE_FIELDS,
  MODEL_MISSING,
  MODEL_TOTALS,
  MODELS,
  Q_FIRST,
  Q_LAST,
  Q_LATENCY,
  Q_MESSAGES,
  Q_TOTALS,
  QUARTER_MISSING,
  QUARTER_MS,
  sectionOf,
  slotHour,
  slotWeekday,
  TABLE_OFFSETS,
  TOKENS,
  TOOLS,
  TOTAL_FIELDS,
  TOTALS_WIDTH,
  type UsageCostQuarterBlock,
  type UsageQuarterRange,
} from "./session-cost-usage-quarters.js";
import type { SessionUsageRollupData } from "./session-cost-usage-rollup.js";
import {
  MESSAGE_COLUMNS,
  TOTAL_COLUMNS,
  UNTIMESTAMPED_USAGE_QUARTER,
  type SessionUsageModelRow as UsageModelRow,
  type SessionUsageQuarterRow as UsageQuarterRow,
  type SessionUsageToolRow as UsageToolRow,
} from "./session-cost-usage-rows.js";

const DAY_MESSAGES = TOTALS_WIDTH;
const DAY_LATENCY = DAY_MESSAGES + MESSAGE_FIELDS.length;
const DAY_WIDTH = ROW.DAY_WIDTH - 1;
const LATENCY_SUM_FIELDS = [0, 1, 5, 6, 7] as const;
const MODEL_COUNT = TOTALS_WIDTH;
const MODEL_WIDTH = TOTALS_WIDTH + 1;
const DM_WIDTH = 3;
const HOUR_TOKENS = 0;
const WEEKDAY_TOKENS = 24;
const HOUR_MESSAGES = 31;
const HOUR_ERRORS = 55;

function createIds() {
  const providers = new Map<string | null, Map<string | null, number>>();
  const models: Array<readonly [string | null, string | null]> = [];
  const toolIds = new Map<string, number>();
  const tools: string[] = [];
  return {
    models,
    tools,
    model(provider: string | null, model: string | null): number {
      let byModel = providers.get(provider);
      if (!byModel) {
        byModel = new Map();
        providers.set(provider, byModel);
      }
      let id = byModel.get(model);
      if (id === undefined) {
        id = models.length;
        models.push([provider, model]);
        byModel.set(model, id);
      }
      return id;
    },
    tool(name: string): number {
      let id = toolIds.get(name);
      if (id === undefined) {
        id = tools.length;
        tools.push(name);
        toolIds.set(name, id);
      }
      return id;
    },
  };
}

class TouchedSet {
  marks = new Uint8Array(64);
  list: number[] = [];
  add(index: number): boolean {
    if (index >= this.marks.length) {
      const grown = new Uint8Array(Math.max(index + 1, this.marks.length * 2));
      grown.set(this.marks);
      this.marks = grown;
    }
    if (this.marks[index]) {
      return false;
    }
    this.marks[index] = 1;
    this.list.push(index);
    return true;
  }
  clear() {
    for (const index of this.list) {
      this.marks[index] = 0;
    }
    this.list = [];
  }
}

export function createUsageOverviewFold(range: UsageQuarterRange) {
  let ids = createIds();
  let dayCapacity = 32;
  let modelCapacity = 8;
  let toolCapacity = 32;
  let days = new Float64Array(dayCapacity * DAY_WIDTH);
  let models = new Float64Array(modelCapacity * MODEL_WIDTH);
  let dayModels = new Float64Array(dayCapacity * modelCapacity * DM_WIDTH);
  let tools = new Float64Array(toolCapacity);
  const touchedDays = new TouchedSet();
  const touchedModels = new TouchedSet();
  const uncertain = new Map<number, Set<number>>();
  const confirmed = new Set<number>();
  let touchedDayModels = new TouchedSet();
  const touchedTools = new TouchedSet();
  const extraTotals = new Float64Array(TOTALS_WIDTH);
  const extraMessages = new Float64Array(MESSAGE_FIELDS.length);
  const hours = new Float64Array(ROW.HOUR_VALUES);
  let precise = false;
  let quarters = 0;
  let firstActivity = Number.NaN;
  let lastActivity = Number.NaN;
  let computedAt = Number.NaN;
  let staleSince = Number.NaN;
  type FamilyMissing = {
    row?: Record<string, number>;
    days: Map<number, Record<string, number>>;
    models: Map<number, Record<string, number>>;
  };
  let missing: FamilyMissing | undefined;

  function reserve() {
    const dayCount = range.dates.length;
    const modelCount = ids.models.length;
    if (dayCount > dayCapacity || modelCount > modelCapacity) {
      const nextDays = Math.max(dayCapacity, dayCount > dayCapacity ? dayCount * 2 : 0);
      const nextModels = Math.max(modelCapacity, modelCount > modelCapacity ? modelCount * 2 : 0);
      if (nextDays * nextModels * DM_WIDTH * Float64Array.BYTES_PER_ELEMENT > 32 * 1024 * 1024) {
        throw new UsageMemoryLimitError();
      }
      const grownDays = new Float64Array(nextDays * DAY_WIDTH);
      grownDays.set(days);
      days = grownDays;
      const grownModels = new Float64Array(nextModels * MODEL_WIDTH);
      grownModels.set(models);
      models = grownModels;
      const grownDayModels = new Float64Array(nextDays * nextModels * DM_WIDTH);
      const touched = new TouchedSet();
      for (const key of touchedDayModels.list) {
        const day = Math.floor(key / modelCapacity);
        const model = key % modelCapacity;
        const next = day * nextModels + model;
        grownDayModels.set(
          dayModels.subarray(key * DM_WIDTH, (key + 1) * DM_WIDTH),
          next * DM_WIDTH,
        );
        touched.add(next);
      }
      dayModels = grownDayModels;
      touchedDayModels = touched;
      dayCapacity = nextDays;
      modelCapacity = nextModels;
    }
    if (ids.tools.length > toolCapacity) {
      toolCapacity = ids.tools.length * 2;
      const grown = new Float64Array(toolCapacity);
      grown.set(tools);
      tools = grown;
    }
  }

  function missingState(): FamilyMissing {
    return (missing ??= { days: new Map(), models: new Map() });
  }

  function recordUncertainty(model: number, day: number, multiple: boolean) {
    if (!multiple && ids.models[model]!.includes("unknown")) {
      confirmed.add(model);
    }
    if (multiple && ids.models[model]!.some((id) => id === null || id === "unknown")) {
      const dates = uncertain.get(model) ?? new Set<number>();
      dates.add(day);
      uncertain.set(model, dates);
    }
  }

  function addModels(block: UsageCostQuarterBlock, rows: number) {
    const length = block.rows[MODELS]!;
    if (length === 0) {
      return;
    }
    const global = block.models.map(([provider, model]) => ids.model(provider, model));
    reserve();
    scratch.modelSlot = growInt32(scratch.modelSlot, length);
    scratch.modelDaySlot = growInt32(scratch.modelDaySlot, length);
    scratch.ownedSlot = growInt32(scratch.ownedSlot, length);
    scratch.ownedDaySlot = growInt32(scratch.ownedDaySlot, length);
    growColumns(length);
    const { dayOfRow, modelSlot, modelDaySlot, ownedSlot, ownedDaySlot } = scratch;
    const { quarterModel, quarterModelDay } = scratch;
    const modelRows = readColumn(block, TABLE_OFFSETS[MODELS]!, length, scratch.columns[0]!);
    const modelIds = readColumn(block, TABLE_OFFSETS[MODELS]! + 1, length, scratch.columns[1]!);
    const owned = readColumn(block, TABLE_OFFSETS[MODELS]! + 3, length, scratch.columns[2]!);
    const calls = readColumn(block, TABLE_OFFSETS[MODELS]! + 2, length, scratch.columns[3]!);
    const dictionaryUses = block.models.some(
      ([provider, model]) =>
        provider === null || model === null || provider === "unknown" || model === "unknown",
    )
      ? new Uint32Array(block.models.length)
      : undefined;
    if (dictionaryUses) {
      for (const id of modelIds.subarray(0, length)) {
        dictionaryUses[id] = dictionaryUses[id]! + 1;
      }
    }
    quarterModel.fill(-1, 0, rows);
    quarterModelDay.fill(-1, 0, rows);
    let ownedCount = 0;
    let shared = false;
    for (let index = 0; index < length; index += 1) {
      const row = modelRows[index]!;
      const day = row < rows ? dayOfRow[row]! : -1;
      let model = -1;
      let key = -1;
      if (day >= 0) {
        model = global[modelIds[index]!]!;
        key = day * modelCapacity + model;
        touchedModels.add(model);
        touchedDayModels.add(key);
        if (dictionaryUses) {
          recordUncertainty(model, day, calls[index]! > 1 || dictionaryUses[modelIds[index]!]! > 1);
        }
      }
      modelSlot[index] = model;
      modelDaySlot[index] = key;
      if (owned[index] === 1) {
        ownedSlot[ownedCount] = model;
        ownedDaySlot[ownedCount] = key;
        ownedCount += 1;
      } else if (day >= 0) {
        quarterModel[row] = model;
        quarterModelDay[row] = key;
        shared = true;
      }
    }
    const callCount = TABLE_OFFSETS[MODELS]! + 2;
    addColumn(models, MODEL_WIDTH, MODEL_COUNT, modelSlot, length, block, callCount);
    addColumn(dayModels, DM_WIDTH, 2, modelDaySlot, length, block, callCount);
    const ownedTotals = TABLE_OFFSETS[MODEL_TOTALS]!;
    for (let field = 0; field < TOTALS_WIDTH; field += 1) {
      addColumn(models, MODEL_WIDTH, field, ownedSlot, ownedCount, block, ownedTotals + field);
      if (shared) {
        const column = quarterColumn(Q_TOTALS + field);
        addColumn(models, MODEL_WIDTH, field, quarterModel, rows, block, column);
      }
    }
    for (const [target, field] of [
      [0, TOKENS],
      [1, COST],
    ] as const) {
      addColumn(dayModels, DM_WIDTH, target, ownedDaySlot, ownedCount, block, ownedTotals + field);
      if (shared) {
        const column = quarterColumn(Q_TOTALS + field);
        addColumn(dayModels, DM_WIDTH, target, quarterModelDay, rows, block, column);
      }
    }
  }

  function addTools(block: UsageCostQuarterBlock, rows: number) {
    const length = block.rows[TOOLS]!;
    if (length === 0) {
      return;
    }
    const global = block.tools.map((name) => ids.tool(name));
    reserve();
    scratch.toolSlot = growInt32(scratch.toolSlot, length);
    growColumns(length);
    const { dayOfRow, toolSlot } = scratch;
    const toolRows = readColumn(block, TABLE_OFFSETS[TOOLS]!, length, scratch.columns[0]!);
    const toolIds = readColumn(block, TABLE_OFFSETS[TOOLS]! + 1, length, scratch.columns[1]!);
    for (let index = 0; index < length; index += 1) {
      const row = toolRows[index]!;
      if (row < rows && dayOfRow[row]! >= 0) {
        const tool = global[toolIds[index]!]!;
        toolSlot[index] = tool;
        touchedTools.add(tool);
      } else {
        toolSlot[index] = -1;
      }
    }
    addColumn(tools, 1, 0, toolSlot, length, block, TABLE_OFFSETS[TOOLS]! + 2);
  }

  function addBlockMissing(block: UsageCostQuarterBlock, first: number, last: number) {
    if (block.rows[QUARTER_MISSING] === 0 && block.rows[MODEL_MISSING] === 0) {
      return;
    }
    const state = missingState();
    const { dayOfRow } = scratch;
    const global = block.models.map(([provider, model]) => ids.model(provider, model));
    const modelLength = block.rows[MODELS]!;
    const modelRows = TABLE_OFFSETS[MODELS]!;
    const quarterCursor = { next: 0 };
    const modelCursor = { next: 0 };
    let ownedIndex = 0;
    let modelIndex = 0;
    for (let row = 0; row <= last; row += 1) {
      const day = row >= first ? dayOfRow[row]! : -1;
      const rowMissing =
        day >= 0 ? readMissing(block, QUARTER_MISSING, quarterCursor, row) : NO_MISSING;
      if (rowMissing.length > 0) {
        addMissing((state.row ??= {}), rowMissing);
        addMissingTo(state.days, day, rowMissing);
      }
      for (
        ;
        modelIndex < modelLength && valueAt(block, modelRows, modelIndex) === row;
        modelIndex += 1
      ) {
        const isOwned = valueAt(block, modelRows + 3, modelIndex) === 1;
        const entries =
          day < 0
            ? NO_MISSING
            : isOwned
              ? readMissing(block, MODEL_MISSING, modelCursor, ownedIndex)
              : rowMissing;
        if (entries.length > 0) {
          addMissingTo(state.models, global[valueAt(block, modelRows + 1, modelIndex)]!, entries);
        }
        if (isOwned) {
          ownedIndex += 1;
        }
      }
    }
  }

  return {
    addInstance(instance: { computedAt: number; staleSince?: number }) {
      computedAt = Number.isNaN(computedAt)
        ? instance.computedAt
        : Math.min(computedAt, instance.computedAt);
      if (instance.staleSince !== undefined) {
        staleSince = Number.isNaN(staleSince)
          ? instance.staleSince
          : Math.min(staleSince, instance.staleSince);
      }
    },
    addBlock(block: UsageCostQuarterBlock): void {
      const [first, last] = locateRows(block, range);
      if (first < 0) {
        return;
      }
      reserve();
      const { dayOfRow, slotOfRow } = scratch;
      const rows = last + 1;
      for (let row = first; row <= last; row += 1) {
        const day = dayOfRow[row]!;
        if (day >= 0 && touchedDays.add(day)) {
          days[day * DAY_WIDTH + DAY_LATENCY + 2] = Number.POSITIVE_INFINITY;
        }
      }
      for (let field = 0; field < TOTALS_WIDTH; field += 1) {
        addColumn(days, DAY_WIDTH, field, dayOfRow, rows, block, quarterColumn(Q_TOTALS + field));
      }
      for (let field = 0; field < MESSAGE_FIELDS.length; field += 1) {
        const column = quarterColumn(Q_MESSAGES + field);
        addColumn(days, DAY_WIDTH, DAY_MESSAGES + field, dayOfRow, rows, block, column);
      }
      if (sectionOf(block, quarterColumn(Q_LATENCY))) {
        for (let field = 0; field < 2; field += 1) {
          const column = quarterColumn(Q_LATENCY + field);
          addColumn(days, DAY_WIDTH, DAY_LATENCY + field, dayOfRow, rows, block, column);
        }
        const [count, min, max, p95] = [0, 2, 3, 4].map((field, index) =>
          readColumn(block, quarterColumn(Q_LATENCY + field), rows, scratch.columns[index]!),
        );
        const { timedUsage } = block;
        for (let row = first; row <= last; row += 1) {
          const day = dayOfRow[row]!;
          if (day >= 0 && count![row]! > 0) {
            const base = day * DAY_WIDTH + DAY_LATENCY;
            days[base + 2] = Math.min(days[base + 2]!, min![row]!);
            days[base + 3] = Math.max(days[base + 3]!, max![row]!);
            days[base + 4] = Math.max(days[base + 4]!, p95![row]!);
            if (timedUsage) {
              for (let field = 0; field < 3; field += 1) {
                const index = base + 5 + field;
                days[index] = days[index]! + timedUsage[row * 3 + field]!;
              }
            }
          }
        }
      }
      const tokens = readColumn(block, quarterColumn(Q_TOTALS + TOKENS), rows, scratch.columns[0]!);
      const messages = readColumn(block, quarterColumn(Q_MESSAGES), rows, scratch.columns[1]!);
      const errors = readColumn(block, quarterColumn(Q_MESSAGES + 5), rows, scratch.columns[2]!);
      for (let row = first; row <= last; row += 1) {
        const slot = slotOfRow[row]!;
        if (slot < 0) {
          continue;
        }
        quarters += 1;
        const hour = slotHour(slot);
        const quarterTokens = tokens[row]!;
        if (quarterTokens > 0) {
          precise = true;
          hours[HOUR_TOKENS + hour] = hours[HOUR_TOKENS + hour]! + quarterTokens;
          const weekday = WEEKDAY_TOKENS + slotWeekday(slot);
          hours[weekday] = hours[weekday]! + quarterTokens;
        }
        hours[HOUR_MESSAGES + hour] = hours[HOUR_MESSAGES + hour]! + messages[row]!;
        hours[HOUR_ERRORS + hour] = hours[HOUR_ERRORS + hour]! + errors[row]!;
      }
      const quarterStart = (row: number) =>
        block.monthStartMs + valueAt(block, quarterColumn(0), row) * QUARTER_MS;
      const firstAt = quarterStart(first) + valueAt(block, quarterColumn(Q_FIRST), first);
      const lastAt = quarterStart(last) + valueAt(block, quarterColumn(Q_LAST), last);
      if (Number.isNaN(firstActivity) || firstAt < firstActivity) {
        firstActivity = firstAt;
      }
      if (Number.isNaN(lastActivity) || lastAt > lastActivity) {
        lastActivity = lastAt;
      }
      addModels(block, rows);
      addTools(block, rows);
      addBlockMissing(block, first, last);
    },
    addSourceRows(source: {
      quarters: ReadonlyArray<{ row: UsageQuarterRow; slot: number }>;
      untimestamped?: UsageQuarterRow;
      models: readonly UsageModelRow[];
      tools: readonly UsageToolRow[];
    }): void {
      const dayOfQuarter = new Map<number, number>();
      const missingOfQuarter = new Map<number, number>();
      for (const { row, slot } of source.quarters) {
        const day = slot >> 8;
        dayOfQuarter.set(row.quarter_time, day);
        missingOfQuarter.set(row.quarter_time, row.missing_cost_entries);
      }
      reserve();
      for (const { row, slot } of source.quarters) {
        const day = slot >> 8;
        if (touchedDays.add(day)) {
          days[day * DAY_WIDTH + DAY_LATENCY + 2] = Number.POSITIVE_INFINITY;
        }
        const base = day * DAY_WIDTH;
        for (const [field, column] of TOTAL_COLUMNS.entries()) {
          days[base + field] = days[base + field]! + row[column];
        }
        for (const [field, column] of MESSAGE_COLUMNS.entries()) {
          days[base + DAY_MESSAGES + field] = days[base + DAY_MESSAGES + field]! + row[column];
        }
        const latency = base + DAY_LATENCY;
        days[latency] = days[latency]! + row.latency_count;
        days[latency + 1] = days[latency + 1]! + row.latency_sum;
        if (row.latency_count > 0) {
          days[latency + 2] = Math.min(days[latency + 2]!, row.latency_min);
          days[latency + 3] = Math.max(days[latency + 3]!, row.latency_max);
          days[latency + 4] = Math.max(days[latency + 4]!, row.latency_p95);
          days[latency + 5] = days[latency + 5]! + row.timed_ms;
          days[latency + 6] = days[latency + 6]! + row.timed_tokens;
          days[latency + 7] = days[latency + 7]! + row.timed_cost;
        }
        quarters += 1;
        const hour = slotHour(slot);
        if (row.total_tokens > 0) {
          precise = true;
          hours[HOUR_TOKENS + hour] = hours[HOUR_TOKENS + hour]! + row.total_tokens;
          const weekday = WEEKDAY_TOKENS + slotWeekday(slot);
          hours[weekday] = hours[weekday]! + row.total_tokens;
        }
        hours[HOUR_MESSAGES + hour] = hours[HOUR_MESSAGES + hour]! + row.messages_total;
        hours[HOUR_ERRORS + hour] = hours[HOUR_ERRORS + hour]! + row.errors;
        const firstAt = row.quarter_time + row.first_offset_ms;
        const lastAt = row.quarter_time + row.last_offset_ms;
        if (Number.isNaN(firstActivity) || firstAt < firstActivity) {
          firstActivity = firstAt;
        }
        if (Number.isNaN(lastActivity) || lastAt > lastActivity) {
          lastActivity = lastAt;
        }
      }
      const untimed = source.untimestamped;
      if (untimed) {
        for (const [field, column] of TOTAL_COLUMNS.entries()) {
          extraTotals[field] = extraTotals[field]! + untimed[column];
        }
        for (const [field, column] of MESSAGE_COLUMNS.entries()) {
          extraMessages[field] = extraMessages[field]! + untimed[column];
        }
        missingOfQuarter.set(UNTIMESTAMPED_USAGE_QUARTER, untimed.missing_cost_entries);
      }
      const quarterMissing = new Map<number, Array<readonly [string, number]>>();
      for (const model of source.models) {
        const day = dayOfQuarter.get(model.quarter_time);
        const untimedModel = model.quarter_time === UNTIMESTAMPED_USAGE_QUARTER;
        if (day === undefined && !(untimedModel && untimed)) {
          continue;
        }
        const id = ids.model(model.provider || null, model.model || null);
        reserve();
        touchedModels.add(id);
        recordUncertainty(id, day ?? -1, model.calls > 1);
        const modelBase = id * MODEL_WIDTH;
        models[modelBase + MODEL_COUNT] = models[modelBase + MODEL_COUNT]! + model.calls;
        for (const [field, column] of TOTAL_COLUMNS.entries()) {
          models[modelBase + field] = models[modelBase + field]! + model[column];
        }
        if (day !== undefined) {
          const key = day * modelCapacity + id;
          touchedDayModels.add(key);
          const dayModel = key * DM_WIDTH;
          dayModels[dayModel] = dayModels[dayModel]! + model.total_tokens;
          dayModels[dayModel + 1] = dayModels[dayModel + 1]! + model.total_cost;
          dayModels[dayModel + 2] = dayModels[dayModel + 2]! + model.calls;
        }
        if (model.missing_cost_entries > 0) {
          const entry = [
            `${model.provider || "unknown"}/${model.model || "unknown"}`,
            model.missing_cost_entries,
          ] as const;
          addMissingTo(missingState().models, id, [entry]);
          const list = quarterMissing.get(model.quarter_time) ?? [];
          list.push(entry);
          quarterMissing.set(model.quarter_time, list);
        }
      }
      for (const [quarterTime, total] of missingOfQuarter) {
        const entries = quarterMissing.get(quarterTime) ?? [];
        const attributed = entries.reduce((sum, [, count]) => sum + count, 0);
        const all =
          total > attributed
            ? [...entries, ["unknown/unknown", total - attributed] as const]
            : entries;
        if (all.length === 0) {
          continue;
        }
        addMissing((missingState().row ??= {}), all);
        const day = dayOfQuarter.get(quarterTime);
        if (day !== undefined) {
          addMissingTo(missingState().days, day, all);
        }
      }
      for (const tool of source.tools) {
        if (
          !dayOfQuarter.has(tool.quarter_time) &&
          !(tool.quarter_time === UNTIMESTAMPED_USAGE_QUARTER && untimed)
        ) {
          continue;
        }
        const id = ids.tool(tool.tool);
        reserve();
        touchedTools.add(id);
        tools[id] = tools[id]! + tool.calls;
      }
    },
    addUntimestamped(rollup: SessionUsageRollupData["untimestamped"]): void {
      for (const [index, field] of TOTAL_FIELDS.entries()) {
        extraTotals[index] = extraTotals[index]! + rollup.totals[field];
      }
      if (rollup.totals.missingCostByModel) {
        addMissing((missingState().row ??= {}), Object.entries(rollup.totals.missingCostByModel));
      }
      for (const [index, field] of MESSAGE_FIELDS.entries()) {
        extraMessages[index] = extraMessages[index]! + rollup.messageCounts[field];
      }
      for (const tool of rollup.tools) {
        const id = ids.tool(tool.name);
        reserve();
        touchedTools.add(id);
        tools[id] = tools[id]! + tool.count;
      }
      for (const entry of rollup.models) {
        const id = ids.model(entry.provider ?? null, entry.model ?? null);
        reserve();
        touchedModels.add(id);
        recordUncertainty(id, -1, entry.count > 1);
        const base = id * MODEL_WIDTH;
        models[base + MODEL_COUNT] = models[base + MODEL_COUNT]! + entry.count;
        for (const [index, field] of TOTAL_FIELDS.entries()) {
          models[base + index] = models[base + index]! + entry.totals[field];
        }
        if (entry.totals.missingCostByModel) {
          addMissingTo(missingState().models, id, Object.entries(entry.totals.missingCostByModel));
        }
      }
    },
    finishInto(batch: ReturnType<typeof createUsageOverviewBatchBuilder>): void {
      const dayOrder = touchedDays.list.toSorted((a, b) =>
        range.dates[a]! < range.dates[b]! ? -1 : 1,
      );
      const modelKeys = touchedModels.list.filter((model) => {
        const base = model * MODEL_WIDTH;
        return (
          models[base + MODEL_COUNT] !== 0 ||
          models[base + TOKENS] !== 0 ||
          models[base + COST] !== 0
        );
      });
      const ordinaryOrder = (keys: number[], daily: boolean) => {
        if (keys.length < 2) {
          return keys;
        }
        const cost = (key: number) =>
          daily ? dayModels[key * DM_WIDTH + 1]! : models[key * MODEL_WIDTH + COST]!;
        const tokens = (key: number) => (daily ? 0 : models[key * MODEL_WIDTH + TOKENS]!);
        if (!keys.some((key) => ids.models[key % modelCapacity]!.includes(null))) {
          return keys.toSorted((a, b) => cost(b) - cost(a) || tokens(b) - tokens(a));
        }
        const groups = new Map<string, { cost: number; tokens: number; keys: number[] }>();
        for (const key of keys) {
          const [provider, model] = ids.models[key % modelCapacity]!;
          const id = usageModelGroup(provider ?? undefined, model ?? undefined);
          const group = groups.get(id) ?? { cost: 0, tokens: 0, keys: [] };
          group.cost += cost(key);
          group.tokens += tokens(key);
          group.keys.push(key);
          groups.set(id, group);
        }
        return Array.from(groups.values())
          .toSorted((a, b) => b.cost - a.cost || b.tokens - a.tokens)
          .flatMap((group) => group.keys);
      };
      const modelOrder = ordinaryOrder(modelKeys, false);
      const dayModelsByDay = new Map<number, number[]>();
      for (const key of touchedDayModels.list) {
        const base = key * DM_WIDTH;
        if (dayModels[base] === 0 && dayModels[base + 1] === 0 && dayModels[base + 2] === 0) {
          continue;
        }
        const day = Math.floor(key / modelCapacity);
        const list = dayModelsByDay.get(day);
        if (list) {
          list.push(key);
        } else {
          dayModelsByDay.set(day, [key]);
        }
      }
      const dayModelOrder = dayOrder.flatMap((day) =>
        ordinaryOrder(dayModelsByDay.get(day) ?? [], true),
      );
      const toolOrder = touchedTools.list.toSorted(
        (a, b) => tools[b]! - tools[a]! || ids.tools[a]!.localeCompare(ids.tools[b]!),
      );
      const { values, base, row } = batch.reserveRow({
        days: dayOrder.length,
        models: modelOrder.length,
        tools: toolOrder.length,
        dayModels: dayModelOrder.length,
        hours: quarters > 0,
      });
      const latency = base + ROW.LATENCY;
      values[latency + 2] = Number.POSITIVE_INFINITY;
      let cursor = base + ROW.HEADER;
      for (const day of dayOrder) {
        const offset = day * DAY_WIDTH;
        values[cursor] = batch.intern(range.dates[day]);
        values.set(days.subarray(offset, offset + DAY_WIDTH), cursor + 1);
        for (let field = 0; field < TOTALS_WIDTH; field += 1) {
          values[base + field] = values[base + field]! + days[offset + field]!;
        }
        for (let field = 0; field < MESSAGE_FIELDS.length; field += 1) {
          values[base + ROW.MESSAGES + field] =
            values[base + ROW.MESSAGES + field]! + days[offset + DAY_MESSAGES + field]!;
        }
        if (days[offset + DAY_LATENCY]! > 0) {
          for (const field of LATENCY_SUM_FIELDS) {
            values[latency + field] =
              values[latency + field]! + days[offset + DAY_LATENCY + field]!;
          }
          values[latency + 2] = Math.min(values[latency + 2]!, days[offset + DAY_LATENCY + 2]!);
          values[latency + 3] = Math.max(values[latency + 3]!, days[offset + DAY_LATENCY + 3]!);
          values[latency + 4] = Math.max(values[latency + 4]!, days[offset + DAY_LATENCY + 4]!);
        }
        cursor += ROW.DAY_WIDTH;
      }
      for (let field = 0; field < TOTALS_WIDTH; field += 1) {
        values[base + field] = values[base + field]! + extraTotals[field]!;
      }
      for (let field = 0; field < MESSAGE_FIELDS.length; field += 1) {
        values[base + ROW.MESSAGES + field] =
          values[base + ROW.MESSAGES + field]! + extraMessages[field]!;
      }
      values[base + ROW.COMPUTED_AT] = computedAt;
      values[base + ROW.STALE_SINCE] = staleSince;
      values[base + ROW.FIRST] = firstActivity;
      values[base + ROW.LAST] = lastActivity;
      values[base + ROW.HOURS] = quarters > 0 ? (precise ? 2 : 1) : 0;
      for (const model of modelOrder) {
        const [provider, name] = ids.models[model]!;
        const offset = model * MODEL_WIDTH;
        values[cursor] = batch.intern(provider);
        values[cursor + 1] = batch.intern(name);
        values[cursor + 2] = models[offset + MODEL_COUNT]!;
        values.set(models.subarray(offset, offset + TOTALS_WIDTH), cursor + 3);
        values[cursor + ROW.MODEL_WIDTH - 1] = uncertain.has(model)
          ? confirmed.has(model)
            ? ROW.MIXED_NAME
            : ROW.UNCERTAIN_NAME
          : 0;
        cursor += ROW.MODEL_WIDTH;
      }
      for (const tool of toolOrder) {
        values[cursor] = batch.intern(ids.tools[tool]);
        values[cursor + 1] = tools[tool]!;
        cursor += ROW.TOOL_WIDTH;
      }
      for (const key of dayModelOrder) {
        const [provider, name] = ids.models[key % modelCapacity]!;
        const offset = key * DM_WIDTH;
        values[cursor] = batch.intern(range.dates[Math.floor(key / modelCapacity)]);
        values[cursor + 1] = batch.intern(provider);
        values[cursor + 2] = batch.intern(name);
        values[cursor + 3] = dayModels[offset]!;
        values[cursor + 4] = dayModels[offset + 1]!;
        values[cursor + 5] = dayModels[offset + 2]!;
        values[cursor + 6] = uncertain
          .get(key % modelCapacity)
          ?.has(Math.floor(key / modelCapacity))
          ? 1
          : 0;
        cursor += ROW.DAY_MODEL_WIDTH;
      }
      if (quarters > 0) {
        values.set(hours, cursor);
      }
      if (missing) {
        if (missing.row) {
          batch.addMissing(row, "", missing.row);
        }
        for (const [index, day] of dayOrder.entries()) {
          const counts = missing.days.get(day);
          if (counts) {
            batch.addMissing(row, `d${index}`, counts);
          }
        }
        for (const [index, model] of modelOrder.entries()) {
          const counts = missing.models.get(model);
          if (counts) {
            batch.addMissing(row, `m${index}`, counts);
          }
        }
      }
      for (const day of touchedDays.list) {
        days.fill(0, day * DAY_WIDTH, (day + 1) * DAY_WIDTH);
      }
      for (const model of touchedModels.list) {
        models.fill(0, model * MODEL_WIDTH, (model + 1) * MODEL_WIDTH);
      }
      for (const key of touchedDayModels.list) {
        dayModels.fill(0, key * DM_WIDTH, (key + 1) * DM_WIDTH);
      }
      for (const tool of touchedTools.list) {
        tools[tool] = 0;
      }
      touchedDays.clear();
      touchedModels.clear();
      uncertain.clear();
      confirmed.clear();
      touchedDayModels.clear();
      touchedTools.clear();
      ids = createIds();
      extraTotals.fill(0);
      extraMessages.fill(0);
      hours.fill(0);
      precise = false;
      quarters = 0;
      firstActivity = Number.NaN;
      lastActivity = Number.NaN;
      computedAt = Number.NaN;
      staleSince = Number.NaN;
      missing = undefined;
    },
  };
}

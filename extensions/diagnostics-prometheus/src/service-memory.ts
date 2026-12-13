import { asNonNegativeFiniteNumber as numericValue } from "openclaw/plugin-sdk/number-runtime";
import type { DiagnosticEventPayload } from "../api.js";
import type { PrometheusMetricStore } from "./prometheus-metric-store.js";

const WORKER_MEMORY_METRICS = [
  ["heapUsed", "openclaw_worker_heap_used_bytes", "heap usage"],
  ["external", "openclaw_worker_external_bytes", "external memory"],
  [
    "arrayBuffers",
    "openclaw_worker_array_buffers_bytes",
    "ArrayBuffer memory (included in external)",
  ],
] as const;

const HEAP_HEADROOM_METRICS = [
  [
    "limit",
    "openclaw_heap_size_limit_bytes",
    "Smallest live isolate V8 heap limit by thread group.",
  ],
  [
    "usedRatio",
    "openclaw_heap_used_ratio",
    "Largest live isolate used/limit ratio by thread group.",
  ],
  [
    "oldBytes",
    "openclaw_heap_old_generation_after_gc_bytes",
    "Largest live isolate old_space plus large_object_space usage at its last observed major GC.",
  ],
  [
    "oldRatio",
    "openclaw_heap_old_generation_after_gc_ratio",
    "Largest live isolate post-major-GC old-generation/heap-limit ratio by thread group.",
  ],
] as const;

type HeapHeadroom = Partial<Record<(typeof HEAP_HEADROOM_METRICS)[number][0], number>>;

function collectHeapHeadroom(
  headroom: HeapHeadroom,
  used: number,
  limit: number | undefined,
  oldBytes: number | undefined,
): void {
  if (limit === undefined || limit <= 0) {
    return;
  }
  headroom.limit = Math.min(headroom.limit ?? limit, limit);
  headroom.usedRatio = Math.max(headroom.usedRatio ?? 0, used / limit);
  if (oldBytes !== undefined) {
    headroom.oldBytes = Math.max(headroom.oldBytes ?? 0, oldBytes);
    // Divide before grouping: an average hides one exhausted isolate among idle workers.
    headroom.oldRatio = Math.max(headroom.oldRatio ?? 0, oldBytes / limit);
  }
}

function recordHeapHeadroom(
  store: PrometheusMetricStore,
  thread: string,
  headroom: HeapHeadroom,
): void {
  for (const [field, name, description] of HEAP_HEADROOM_METRICS) {
    store.gauge(name, description, { thread }, headroom[field]);
  }
}

type WorkerMemoryTotals = HeapHeadroom & {
  count: number;
  sampled: number;
  heapUsed?: number;
  external?: number;
  arrayBuffers?: number;
  heapSpaces?: Map<string, number>;
};

export function recordMemorySample(
  store: PrometheusMetricStore,
  memory: Extract<DiagnosticEventPayload, { type: "diagnostic.memory.sample" }>["memory"],
  byteBuckets: number[],
): void {
  store.replaceGaugeSnapshot(() => recordMemoryMetrics(store, memory, byteBuckets));
}

function recordMemoryMetrics(
  store: PrometheusMetricStore,
  memory: Extract<DiagnosticEventPayload, { type: "diagnostic.memory.sample" }>["memory"],
  byteBuckets: number[],
): void {
  for (const [, name] of HEAP_HEADROOM_METRICS) {
    store.clearGauges(name);
  }
  const mainHeadroom: HeapHeadroom = {};
  collectHeapHeadroom(
    mainHeadroom,
    memory.heapUsedBytes,
    memory.heapSizeLimitBytes,
    memory.oldGenerationAfterGcBytes,
  );
  recordHeapHeadroom(store, "main", mainHeadroom);
  store.clearGauges("openclaw_process_anonymous_memory_bytes");
  for (const [kind, field] of [
    ["rss", "anonymousRssBytes"],
    ["swap", "anonymousSwapBytes"],
  ] as const) {
    store.gauge(
      "openclaw_process_anonymous_memory_bytes",
      "Latest Linux process anonymous RSS and swap; includes managed heaps and buffers, not allocator totals.",
      { kind },
      numericValue(memory[field]),
    );
  }
  const matchedIoMetric = "openclaw_worker_matched_8byte_io_pairs_per_second";
  store.clearGauges(matchedIoMetric);
  if (memory.workerMatchedIo) {
    store.gauge(
      matchedIoMetric,
      "Highest Linux worker rate of approximately matched eight-byte reads and writes.",
      { script: memory.workerMatchedIo.script },
      memory.workerMatchedIo.pairsPerSecond,
    );
  }
  store.clearGauges("openclaw_worker_pool_admitted_tasks");
  store.clearGauges("openclaw_worker_pool_admitted_input_bytes");
  for (const { kind, tasks, inputBytes } of memory.workerPoolAdmission ?? []) {
    store.gauge(
      "openclaw_worker_pool_admitted_tasks",
      "Tasks charged to live main-isolate worker pool admission budgets, by worker kind.",
      { kind },
      tasks,
    );
    store.gauge(
      "openclaw_worker_pool_admitted_input_bytes",
      "Caller-supplied input bytes charged to live main-isolate worker pool admission budgets.",
      { kind },
      inputBytes,
    );
  }
  store.gauge(
    "openclaw_session_actor_replica_entries",
    "Main-isolate session actor replica cells holding session or transcript data.",
    {},
    memory.sessionActorReplica?.entries,
  );
  store.gauge(
    "openclaw_session_actor_replica_estimated_bytes",
    "Estimated bytes charged to the main-isolate session actor replica cache budget.",
    {},
    memory.sessionActorReplica?.estimatedBytes,
  );
  store.gauge(
    "openclaw_sqlite_cached_statements",
    "Prepared statements held in main-isolate SQLite Kysely statement caches.",
    {},
    memory.sqliteCachedStatements,
  );
  for (const message of memory.workerMessages ?? []) {
    const labels = { kind: message.kind, direction: message.direction };
    store.counterValue(
      "openclaw_worker_messages_total",
      "Messages crossing the Gateway main-thread worker boundary.",
      labels,
      message.messages,
    );
    for (const [requestClass, bytes] of Object.entries(
      message.payloadBytesByRequestClass ?? {
        [message.kind === "sqlite_request" ||
        message.kind === "sqlite_reply" ||
        message.kind === "authority"
          ? "other"
          : ""]: message.payloadBytes,
      },
    )) {
      store.counterValue(
        "openclaw_worker_message_payload_bytes_total",
        "Known worker payload bytes, excluding transport framing and unmeasured object graphs.",
        requestClass ? { ...labels, request_class: requestClass } : labels,
        bytes,
      );
    }
    store.counterValue(
      "openclaw_worker_message_unmeasured_total",
      "Worker messages without a known payload size; these do not contribute to payload bytes.",
      labels,
      message.unmeasuredMessages,
    );
    for (const [requestClass, components] of Object.entries(message.payloadComponents ?? {})) {
      for (const [component, sample] of Object.entries(components)) {
        const componentLabels = { request_class: requestClass, component };
        store.counterValue(
          "openclaw_worker_authority_component_sampled_bytes_total",
          "Sampled worker-to-main actor facts bytes; bounded marginal V8 sizes, one in 128 operations on average.",
          componentLabels,
          sample.bytes,
        );
        for (const [result, count] of [
          ["measured", sample.samples],
          ["unmeasured", sample.unmeasured],
        ] as const) {
          store.counterValue(
            "openclaw_worker_authority_component_samples_total",
            "Actor authority component samples; failed receipt attribution retains known bytes in receipt_other.",
            { ...componentLabels, result },
            count,
          );
        }
      }
    }
  }
  for (const reader of memory.sqliteReaderMetrics ?? []) {
    const labels = { reader_operation: reader.operation };
    store.counterValue(
      "openclaw_sqlite_reader_operations_total",
      "Measured outer reader operations in direct workers, including failures and retired workers.",
      labels,
      reader.count,
    );
    store.counterValue(
      "openclaw_sqlite_reader_read_bytes_total",
      "Linux physical storage bytes read by outer reader operations, including sub-threshold reads.",
      labels,
      reader.readBytes,
    );
  }
  for (const selection of memory.sessionRowSelections?.selections ?? []) {
    const labels = { kind: selection.kind, task: selection.task };
    store.counterValue(
      "openclaw_session_row_selections_total",
      "Successful resident session-row selections by query shape and enclosing task.",
      labels,
      selection.calls,
    );
    store.counterValue(
      "openclaw_session_row_selection_rows_total",
      "Resident session rows returned by selections, before federation and visibility filtering.",
      labels,
      selection.rows,
    );
  }
  if (memory.sessionRowSelections) {
    for (const partition of memory.sessionRowSelections.partitions) {
      for (const outcome of ["hits", "misses"] as const) {
        store.counterValue(
          "openclaw_session_row_partition_cache_total",
          "Retained session-list partition lookups by outcome and enclosing selection task.",
          { task: partition.task, outcome: outcome === "hits" ? "hit" : "miss" },
          partition[outcome],
        );
      }
    }
    for (const revision of memory.sessionRowSelections.partitionRevisions) {
      store.counterValue(
        "openclaw_session_row_partition_revisions_total",
        "Session-list partition revisions by synchronous internal change scope; excludes initial partitions.",
        { reason: revision.reason },
        revision.changes,
      );
    }
    store.counterValue(
      "openclaw_session_row_selection_resets_total",
      "Broad session-row selection invalidations, including topology replacement and disposal.",
      {},
      memory.sessionRowSelections.resets,
    );
  }
  for (const worker of memory.workerLifecycle ?? []) {
    store.counterValue(
      "openclaw_worker_started_total",
      "Worker isolates created by bounded script basename.",
      { script: worker.script },
      worker.started,
    );
    for (const { reason, count } of worker.retired) {
      store.counterValue(
        "openclaw_worker_retired_total",
        "Worker isolates confirmed exited by owner retirement reason.",
        { script: worker.script, reason },
        count,
      );
    }
  }
  for (const worker of memory.workerTaskMetrics ?? []) {
    const labels = { worker_class: worker.workerClass, script: worker.script };
    if (worker.tasksCompleted !== undefined) {
      store.counterValue(
        "openclaw_worker_tasks_completed_total",
        "Observed terminal task replies from pool workers, including handled failures.",
        labels,
        worker.tasksCompleted,
      );
    }
    store.gauge(
      "openclaw_worker_heap_used_high_water_bytes",
      "Largest observed worker heap usage, retained across worker retirement.",
      labels,
      worker.heapUsedHighWaterBytes,
    );
    for (const gc of worker.gc) {
      const gcLabels = { ...labels, kind: gc.kind };
      store.counterValue(
        "openclaw_worker_gc_duration_seconds_total",
        "Observed worker garbage collection duration, retained across worker retirement.",
        gcLabels,
        gc.durationMs / 1000,
      );
      store.counterValue(
        "openclaw_worker_gc_collections_total",
        "Observed worker garbage collections, retained across worker retirement.",
        gcLabels,
        gc.count,
      );
      store.counterValue(
        "openclaw_worker_gc_reclaimed_bytes_total",
        "Sum of positive heap usage decreases across observed worker garbage collections.",
        gcLabels,
        gc.reclaimedBytes,
      );
    }
  }
  if (memory.workerHeapTotalBytes === undefined || memory.workerHeapUsedBytes === undefined) {
    store.clearGauges("openclaw_memory_bytes");
  }
  for (const [kind, field] of [
    ["rss", "rssBytes"],
    ["heap_total", "heapTotalBytes"],
    ["heap_used", "heapUsedBytes"],
    ["external", "externalBytes"],
    ["array_buffers", "arrayBuffersBytes"],
    ["worker_heap_total", "workerHeapTotalBytes"],
    ["worker_heap_used", "workerHeapUsedBytes"],
  ] as const) {
    store.gauge(
      "openclaw_memory_bytes",
      "Latest process memory usage by memory kind.",
      { kind },
      numericValue(memory[field]),
    );
  }
  for (const [name, field] of [
    ["openclaw_worker_count", "workerCount"],
    ["openclaw_worker_heap_sampled_count", "workerHeapSampledCount"],
  ] as const) {
    store.clearGauges(name);
    store.gauge(name, "Worker isolate counts.", {}, numericValue(memory[field]));
  }
  store.clearGauges("openclaw_heap_space_bytes");
  for (const space of memory.heapSpaces ?? []) {
    for (const [stat, field] of [
      ["used", "space_used_size"],
      ["size", "space_size"],
      ["available", "space_available_size"],
      ["physical", "physical_space_size"],
    ] as const) {
      store.gauge(
        "openclaw_heap_space_bytes",
        "Latest main-isolate V8 heap space usage in bytes.",
        { space: space.space_name, stat },
        space[field],
      );
    }
  }
  // The resource owner supplies bounded script names and retires stale/exit samples.
  const workers = new Map<string, WorkerMemoryTotals>();
  store.clearGauges("openclaw_code_mode_worker_heap_bytes");
  store.clearGauges("openclaw_code_mode_worker_memory_bytes");
  for (const worker of memory.workerHeaps ?? []) {
    if (worker.workerSlot !== undefined) {
      for (const [kind, value] of [
        ["used", worker.heapUsed],
        ["limit", worker.heapSizeLimitBytes],
      ] as const) {
        store.gauge(
          "openclaw_code_mode_worker_heap_bytes",
          "Latest live Code Mode isolate heap usage and limit by reusable worker slot.",
          { slot: String(worker.workerSlot), kind },
          value,
        );
      }
      for (const [kind, value] of [
        ["external", worker.external],
        ["array_buffers", worker.arrayBuffers],
      ] as const) {
        store.gauge(
          "openclaw_code_mode_worker_memory_bytes",
          "Latest live Code Mode isolate external and ArrayBuffer memory (included in external) by reusable worker slot.",
          { slot: String(worker.workerSlot), kind },
          value,
        );
      }
    }
    const totals: WorkerMemoryTotals = workers.get(worker.script) ?? { count: 0, sampled: 0 };
    totals.count++;
    totals.sampled++;
    collectHeapHeadroom(
      totals,
      worker.heapUsed,
      worker.heapSizeLimitBytes,
      worker.oldGenerationAfterGcBytes,
    );
    for (const [field] of WORKER_MEMORY_METRICS) {
      const value = worker[field];
      if (value !== undefined) {
        totals[field] = (totals[field] ?? 0) + value;
      }
    }
    for (const space of worker.heapSpaces ?? []) {
      totals.heapSpaces ??= new Map();
      totals.heapSpaces.set(
        space.space_name,
        (totals.heapSpaces.get(space.space_name) ?? 0) + space.space_used_size,
      );
    }
    workers.set(worker.script, totals);
  }
  for (const worker of memory.workerMemoryMissing ?? []) {
    const totals = workers.get(worker.script) ?? { count: 0, sampled: 0 };
    totals.count++;
    workers.set(worker.script, totals);
  }
  for (const [, name] of WORKER_MEMORY_METRICS) {
    store.clearGauges(name);
  }
  store.clearGauges("openclaw_worker_heap_space_used_bytes");
  for (const [script, totals] of workers) {
    recordHeapHeadroom(store, script, totals);
    store.gauge("openclaw_worker_count", "Worker isolate counts.", { script }, totals.count);
    store.gauge(
      "openclaw_worker_heap_sampled_count",
      "Worker isolate counts.",
      { script },
      totals.sampled,
    );
    for (const [field, name, description] of WORKER_MEMORY_METRICS) {
      store.gauge(
        name,
        `Latest live Worker ${description} by bounded script basename.`,
        { script },
        totals[field],
      );
    }
    for (const [space, bytes] of totals.heapSpaces ?? []) {
      store.gauge(
        "openclaw_worker_heap_space_used_bytes",
        "Latest live Worker V8 heap space usage by bounded script basename.",
        { script, space },
        bytes,
      );
    }
  }
  store.histogram(
    "openclaw_memory_rss_bytes",
    "RSS memory sample distribution in bytes.",
    {},
    numericValue(memory.rssBytes),
    byteBuckets,
  );
}

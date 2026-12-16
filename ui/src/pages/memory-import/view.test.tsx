import { expectDefined } from "@openclaw/normalization-core";
import { createMemo } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSelectElement } from "../../components/agent-select.tsx";
import { i18n, t } from "../../i18n/index.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { MemoryImport } from "./view.tsx";

type MemoryImportProps = Omit<Parameters<typeof MemoryImport>[0], "readPlan" | "readScope">;
const research = { id: "research", name: "Research", identity: { emoji: "🔎" } };
const writer = { id: "writer", name: "Writer" };

const summary = {
  total: 2,
  planned: 0,
  migrated: 0,
  skipped: 0,
  conflicts: 0,
  errors: 0,
  sensitive: 0,
};

function createPlan(): NonNullable<MemoryImportProps["plan"]> {
  return {
    agentId: "research",
    workspace: "/tmp/openclaw-research",
    providers: [
      {
        providerId: "codex",
        label: "Codex",
        description: "Import Codex memory.",
        found: true,
        source: "/tmp/codex",
        target: "/tmp/openclaw-research",
        summary: { ...summary, planned: 2 },
        items: ["MEMORY.md", "memory_summary.md"].map((name) => ({
          id: `memory:codex:${name}`,
          status: "planned" as const,
          source: `/tmp/codex/memories/${name}`,
          details: { collectionId: "codex", collectionLabel: "Codex", relativePath: name },
        })),
      },
    ],
  };
}

function createProps(overrides: Partial<MemoryImportProps> = {}): MemoryImportProps {
  return {
    connected: true,
    canAdmin: true,
    actorAuth: { scopes: ["operator.admin"] },
    agents: [{ id: "research", name: "Research" }],
    selectedAgentId: "research",
    plan: createPlan(),
    loading: false,
    error: null,
    replaceExisting: false,
    selectedByProvider: {
      codex: ["memory:codex:MEMORY.md", "memory:codex:memory_summary.md"],
    },
    applyingProviderId: null,
    pendingProviderId: null,
    lastResults: {},
    backfillAvailable: true,
    backfillFrom: "",
    backfillTo: "",
    backfillBusy: null,
    readPreview: () => null,
    backfillProgress: null,
    backfillRollbackResult: null,
    backfillRollbackPending: false,
    onSelectAgent: vi.fn(),
    onReplaceExisting: vi.fn(),
    onRefresh: vi.fn(),
    onToggleCollection: vi.fn(),
    onRequestImport: vi.fn(),
    onConfirmImport: vi.fn(),
    onCancelImport: vi.fn(),
    onBackfillFromChange: vi.fn(),
    onBackfillToChange: vi.fn(),
    onBackfillPreview: vi.fn(),
    onBackfillApply: vi.fn(),
    onBackfillRollbackRequest: vi.fn(),
    onBackfillRollbackConfirm: vi.fn(),
    onBackfillRollbackCancel: vi.fn(),
    ...overrides,
  };
}

function renderView(overrides: Partial<MemoryImportProps> = {}) {
  const { container } = mountSolid(() => {
    const props = createProps(overrides);
    const readPlan = createMemo(() =>
      props.loading && !props.plan ? new Promise<never>(() => {}) : props.plan,
    );
    return <MemoryImport {...props} readPlan={readPlan} readScope={props} />;
  });
  flush();
  return container;
}

function findButton(container: Element, testId: string) {
  return expectDefined(
    container.querySelector<HTMLButtonElement>(`[data-test-id='${testId}']`),
    testId,
  );
}

describe("renderMemoryImport", () => {
  it("keeps a known permission block distinct from disconnection", () => {
    const container = renderView({
      connected: false,
      canAdmin: false,
      actorAuth: { scopes: ["operator.read"] },
    });
    expect(container.textContent).toContain(t("memoryImport.adminRequired"));
    expect(container.textContent).not.toContain(t("memoryImport.disconnected"));
  });

  it("asks an unknown actor to reconnect before importing", () => {
    const container = renderView({ connected: false, canAdmin: false, actorAuth: null });
    expect(container.textContent).toContain(t("memoryImport.disconnected"));
    expect(container.textContent).not.toContain(t("memoryImport.adminRequired"));
  });

  it("keeps import plan read failures inline", () => {
    const container = renderView({ error: "Synthetic load detail" });
    const alert = container.querySelector("[role='alert']");
    expect(alert?.textContent).toContain(t("memoryImport.loadFailed"));
    expect(alert?.textContent).toContain("Synthetic load detail");
  });

  it("renders shared skeletons while the import plan is loading", () => {
    const container = renderView({ loading: true, plan: null });
    const blocks = container.querySelectorAll(".memory-import__skeleton");
    expect(blocks).toHaveLength(2);
    expect([...blocks].every((block) => block.classList.contains("skeleton"))).toBe(true);
  });

  beforeEach(async () => {
    vi.stubGlobal("localStorage", createStorageMock());
    await i18n.setLocale("en");
  });

  afterEach(() => {
    cleanupSolid();
    vi.unstubAllGlobals();
  });

  it("shows why a memory file conflicts without changing a ready row", () => {
    const plan = createPlan();
    Object.assign(plan.providers[0]!.items[0]!, {
      status: "conflict",
      reason: "target is not a regular file",
    });
    const rows = renderView({ plan }).querySelectorAll(".memory-import__files li");
    expect(rows[0]?.textContent).toContain(
      "Something else with this name is already there and can't be replaced.",
    );
    expect(rows[1]?.textContent).toBe("memory_summary.mdReady");
  });

  it("groups memory files and toggles the exact collection without an unnecessary agent picker", () => {
    const onToggleCollection = vi.fn();
    const container = renderView({ onToggleCollection });
    expect(container.textContent).toContain("MEMORY.md");
    expect(container.textContent).toContain("memory_summary.md");
    expect(container.textContent).toContain("/tmp/openclaw-research/memory/imports/");
    expect(container.textContent).toContain("Consolidated Codex memory files.");
    expect(container.textContent).not.toContain("Import Codex memory.");
    expect(container.querySelector('openclaw-agent-select[name="memory-import-agent"]')).toBeNull();
    expect(container.textContent).not.toContain("Destination agent");
    const checkbox = expectDefined(
      container.querySelector<HTMLInputElement>(".memory-import__collection-choice input"),
      "collection checkbox",
    );
    checkbox.checked = false;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onToggleCollection).toHaveBeenCalledWith(
      "codex",
      ["memory:codex:MEMORY.md", "memory:codex:memory_summary.md"],
      false,
    );
  });

  it("renders the avatar agent picker and routes agent changes", async () => {
    const onSelectAgent = vi.fn();
    const container = renderView({
      agents: [research, { ...writer, name: research.name }],
      onSelectAgent,
    });

    const picker = container.querySelector<AgentSelectElement>(
      'openclaw-agent-select[name="memory-import-agent"]',
    );
    await picker?.updateComplete;
    expect(picker?.options.map((option) => option.value)).toEqual(["research", "writer"]);
    expect(picker?.querySelector(".identity-avatar__text")?.getAttribute("data-avatar")).toBe("🔎");

    picker?.querySelector<HTMLButtonElement>(".agent-select__trigger")?.click();
    const choices = () => [...picker!.querySelectorAll<HTMLElement>("[role=option]")];
    await waitForSolid(() => expect(choices()).toHaveLength(2));
    expect(choices().map((choice) => choice.getAttribute("aria-label"))).toEqual([
      `${research.name}, research`,
      `${research.name}, writer`,
    ]);
    const target = choices().find((choice) =>
      choice.getAttribute("aria-label")?.endsWith(", writer"),
    );
    expect(target?.textContent).toContain("writer");
    target!.click();
    expect(onSelectAgent).toHaveBeenCalledExactlyOnceWith("writer");
  });

  it.each([
    {
      surface: "preview",
      expectedSummary: "Candidates: 1 · Days: 1",
      props: {
        readPreview: () => ({
          days: 1,
          candidates: 1,
          perDay: [{ day: "2026-07-01", candidateCount: 1, sample: ["Bring a notebook."] }],
          staged: 0,
          legacyProgress: [{ source: "older-session", firstLine: 3, count: 1 }],
        }),
      },
    },
    {
      surface: "progress",
      expectedSummary: "Added to short-term memory: 1",
      props: {
        backfillProgress: {
          days: 1,
          candidates: 1,
          staged: 1,
          complete: true,
          hasLegacyMatches: true,
        },
      },
    },
  ])(
    "explains legacy omissions alongside the $surface result",
    ({ surface, expectedSummary, props }) => {
      const container = renderView(props);
      const result = expectDefined(
        container.querySelector(`.memory-import__backfill-${surface}`),
        `backfill ${surface}`,
      );
      expect(result.querySelector("strong")?.textContent).toBe(expectedSummary);
      expect(result.querySelector(".callout.warn")?.textContent).toBe(
        "OpenClaw left out some messages to avoid duplicates. It couldn’t tell whether they’d already been imported.",
      );
    },
  );

  it("explains the cursor reset before confirming session backfill rollback", () => {
    const onBackfillRollbackConfirm = vi.fn();
    const container = renderView({ backfillRollbackPending: true, onBackfillRollbackConfirm });
    expect(container.textContent).toContain(
      "session or REM backfill added to DREAMS.md in this workspace",
    );
    expect(container.textContent).toContain("Session backfill cursors are rewound");
    expect(findButton(container, "memory-backfill-rollback-confirm").disabled).toBe(false);
    findButton(container, "memory-backfill-rollback-confirm").click();
    expect(onBackfillRollbackConfirm).toHaveBeenCalledOnce();
  });

  it("serializes memory imports with backfill mutations", () => {
    const importing = renderView({ applyingProviderId: "codex" });
    expect(findButton(importing, "memory-backfill-apply").disabled).toBe(true);
    const backfilling = renderView({ backfillBusy: "apply" });
    expect(findButton(backfilling, "memory-import-provider-button").disabled).toBe(true);
  });

  it("requires confirmation and explains replacement backups", () => {
    const onConfirmImport = vi.fn();
    const container = renderView({
      pendingProviderId: "codex",
      replaceExisting: true,
      onConfirmImport,
    });
    expect(container.textContent).toContain("backed up in the migration report");
    expect(findButton(container, "memory-import-confirm").disabled).toBe(false);
    findButton(container, "memory-import-confirm").click();
    expect(onConfirmImport).toHaveBeenCalledOnce();
  });

  it("disables confirmation actions while an import is running", () => {
    const onConfirmImport = vi.fn();
    const onCancelImport = vi.fn();
    const container = renderView({
      agents: [research, writer],
      pendingProviderId: "codex",
      applyingProviderId: "codex",
      onConfirmImport,
      onCancelImport,
    });

    const buttons = [
      ...container.querySelectorAll<HTMLButtonElement>("openclaw-modal-actions button"),
    ];
    expect(buttons).toMatchObject([{ disabled: true }, { disabled: true }]);
    buttons[0]?.click();
    expect(onConfirmImport).not.toHaveBeenCalled();
    container
      .querySelector("openclaw-modal-dialog")
      ?.dispatchEvent(new CustomEvent("modal-cancel", { bubbles: true }));
    expect(onCancelImport).not.toHaveBeenCalled();

    const refresh = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.getAttribute("aria-label") === "Refresh",
    );
    expect(refresh?.disabled).toBe(true);
    for (const selector of [
      'openclaw-agent-select[name="memory-import-agent"]',
      "[data-test-id='memory-import-provider-button']",
      ".memory-import__collection-choice input",
    ]) {
      expect(container.querySelector(selector)).toMatchObject({ disabled: true });
    }
  });

  it("shows partial import failures with the saved report", () => {
    const plan = createPlan();
    Object.assign(plan.providers[0]!, { found: false, error: "provider rescan failed" });
    const container = renderView({
      plan,
      lastResults: {
        codex: {
          providerId: "codex",
          source: "/tmp/codex",
          summary: { ...summary, migrated: 1, errors: 1 },
          items: [
            {
              id: "memory:codex:MEMORY.md",
              status: "error",
              target: "/tmp/workspace/memory/imports/codex/MEMORY.md",
              reason: "replacement interrupted",
              details: {
                recoveryPath: "/tmp/workspace/.openclaw-memory-import-staging/MEMORY.md",
                recoveryRecordPath: "/tmp/migration-report/recovery-required.json",
                backupPath: "/tmp/migration-report/item-backups/MEMORY.md",
              },
            },
            {
              id: "memory:codex:memory_summary.md",
              status: "migrated",
              target: "/tmp/workspace/memory/imports/codex/memory_summary.md",
              details: { recoveryRecordPath: "/tmp/recovery-complete.json" },
            },
          ],
          reportDir: "/tmp/migration-report",
        },
      },
    });

    const result = container.querySelector(".memory-import__result--incomplete");
    expect(result?.getAttribute("role")).toBe("alert");
    expect(container.textContent).toContain("provider rescan failed");
    expect(container.textContent).not.toContain(t("memoryImport.notFound"));
    expect(result?.textContent).toContain("Import incomplete");
    expect(result?.textContent).toContain("1 imported · 1 failed · 0 conflicts");
    expect(result?.textContent).toContain("report saved");
    expect(result?.textContent).toContain("/tmp/migration-report");
    expect(result?.textContent).toContain("replacement interrupted");
    expect(result?.textContent).toContain(
      "/tmp/workspace/.openclaw-memory-import-staging/MEMORY.md",
    );
    expect(result?.textContent).toContain("Recovery file");
    expect(result?.textContent).toContain("Recovery journal");
    expect(result?.textContent).toContain("Item backup");
    expect(result?.textContent).toContain("/tmp/migration-report/recovery-required.json");
    expect(result?.textContent).toContain("/tmp/migration-report/item-backups/MEMORY.md");
    expect(result?.textContent).toContain("/tmp/recovery-complete.json");
  });
});

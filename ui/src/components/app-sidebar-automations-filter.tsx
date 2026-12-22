import type { ApplicationContext } from "../app/context.ts";
import { registerCronEnglish } from "../i18n/locales/en-cron.ts";
import { listSelectableAgents, normalizeAgentLabel } from "../lib/agents/display.ts";
import { automationGroups } from "../lib/cron/automation-groups.ts";
import {
  automationsFilter,
  automationsFiltered,
  DEFAULT_AUTOMATIONS_FILTER,
  setAutomationsFilter,
  type AutomationsFilter,
} from "../lib/cron/automations-filter.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { getLocale, registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { resolveSessionNavigationAgentId } from "../lib/sessions/route-navigation.ts";
import { normalizeAgentId } from "../lib/sessions/session-key.ts";
import {
  renderSidebarSectionFilterMenu,
  SectionFilter,
  type SidebarSectionFilterPicker,
} from "./app-sidebar-section-filter.tsx";
import type { SidebarMenusOwner } from "./sidebar-menus-types.ts";
import type { SidebarMenus } from "./sidebar-menus.tsx";

registerEnglishCatalog(registerCronEnglish);

type Choice = Exclude<keyof AutomationsFilter, "agentId">;

function choice<K extends Choice>(
  key: K,
  label: string,
  options: readonly { value: AutomationsFilter[K]; label: string }[],
): SidebarSectionFilterPicker {
  return {
    id: `sidebar-automations-${key}`,
    label,
    value: automationsFilter()[key],
    options,
    onChange: (value) => {
      const option = options.find((candidate) => candidate.value === value);
      if (option) {
        setAutomationsFilter({ ...automationsFilter(), [key]: option.value });
      }
    },
  };
}

export function renderSidebarAutomationsFilterMenuForMenus(
  menus: SidebarMenus,
  host: SidebarMenusOwner,
) {
  return renderSidebarSectionFilterMenu(
    menus,
    "automationsFilter",
    automationFilterOptions(host.sessionDataContext),
  );
}

export function AutomationsFilter() {
  const context = useApplication();
  return <SectionFilter options={automationFilterOptions(context)} />;
}

function automationFilterOptions(context: ApplicationContext | undefined) {
  const agentValue = () => {
    const agentId = automationsFilter().agentId;
    return agentId === null
      ? ""
      : (agentId ?? (context ? resolveSessionNavigationAgentId(context) : ""));
  };
  const agents = () =>
    listSelectableAgents(context?.agents.state.agentsList?.agents ?? []).map((agent) => ({
      value: normalizeAgentId(agent.id),
      label: normalizeAgentLabel(agent),
    }));
  return {
    label: t("cron.list.filters"),
    resetLabel: t("cron.jobs.reset"),
    filtered: automationsFiltered,
    onReset: () => setAutomationsFilter(DEFAULT_AUTOMATIONS_FILTER),
    pickers: () => [
      ...(agents().length > 1
        ? [
            {
              id: "sidebar-automations-agent",
              label: t("agentScope.label"),
              value: agentValue(),
              options: [{ value: "", label: t("agentScope.allAgents") }, ...agents()],
              onChange: (value: string) =>
                setAutomationsFilter({ ...automationsFilter(), agentId: value || null }),
            },
          ]
        : []),
      choice("status", t("cron.runs.status"), [
        { value: "all", label: t("cron.tabs.all") },
        ...automationGroups.map((value) => ({ value, label: t(`cron.tabs.${value}`) })),
      ]),
      choice("scheduleKind", t("cron.jobs.schedule"), [
        { value: "all", label: t("cron.jobs.all") },
        { value: "at", label: t("cron.form.repeatOnce") },
        { value: "every", label: t("cron.form.repeatInterval") },
        {
          value: "cron",
          label: new Intl.ListFormat(getLocale(), { type: "disjunction" }).format([
            t("cron.schedule.hourly"),
            t("cron.schedule.daily"),
            t("cron.schedule.weekly"),
            t("cron.schedule.monthly"),
            t("cron.schedule.custom"),
          ]),
        },
        { value: "event", label: t("cron.events.label") },
        { value: "on-exit", label: t("cron.form.repeatOnExit") },
        { value: "stream", label: t("cron.form.repeatStream") },
      ]),
      choice("lastRun", t("cron.jobs.lastRun"), [
        { value: "all", label: t("cron.jobs.all") },
        { value: "ok", label: t("cron.runs.runStatusOk") },
        { value: "error", label: t("cron.runs.runStatusError") },
        { value: "skipped", label: t("cron.runs.runStatusSkipped") },
        { value: "unknown", label: t("cron.runs.runStatusUnknown") },
      ]),
      choice("trigger", t("cron.jobs.condition"), [
        { value: "all", label: t("cron.jobs.all") },
        { value: "conditional", label: t("cron.jobs.conditional") },
        { value: "unconditional", label: t("cron.jobs.unconditional") },
      ]),
      choice("sort", t("cron.jobs.sort"), [
        { value: "name", label: t("cron.jobs.name") },
        { value: "nextRunAtMs", label: t("cron.jobs.nextRun") },
        { value: "updatedAtMs", label: t("cron.jobs.recentlyUpdated") },
      ]),
      choice("sortDir", t("cron.jobs.direction"), [
        { value: "asc", label: t("cron.jobs.ascending") },
        { value: "desc", label: t("cron.jobs.descending") },
      ]),
    ],
  };
}

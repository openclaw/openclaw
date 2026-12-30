import { renderCaptureView } from "./ui-render-capture.js";
import {
  renderChatView,
  renderEventsView,
  renderReportView,
  renderResultsView,
} from "./ui-render-content.js";
import { renderEvidenceView } from "./ui-render-evidence.js";
import { createScenarioOutcomeLookup, type ScenarioOutcomeLookup } from "./ui-render-scenario.js";
import { renderHeader, renderSidebar, renderTabBar } from "./ui-render-shell.js";
import type { UiState } from "./ui-types.js";

export * from "./ui-types.js";

function renderActiveTab(state: UiState, findOutcome: ScenarioOutcomeLookup): string {
  switch (state.activeTab) {
    case "chat":
      return renderChatView(state);
    case "results":
      return renderResultsView(state, findOutcome);
    case "evidence":
      return renderEvidenceView(state);
    case "report":
      return renderReportView(state);
    case "events":
      return renderEventsView(state);
    case "capture":
      return renderCaptureView(state);
    default:
      return renderChatView(state);
  }
}

export function renderQaLabUi(state: UiState): string {
  const findOutcome = createScenarioOutcomeLookup(state.scenarioRun?.scenarios);
  const shellClasses = [
    "app-shell",
    state.sidebarCollapsed ? "app-shell--sidebar-collapsed" : "",
    state.activeTab === "evidence" ? "app-shell--evidence-focus" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `
    <div class="${shellClasses}" data-theme="${state.theme}">
      ${renderHeader(state)}
      <div class="layout">
        ${renderSidebar(state, findOutcome)}
        <main class="main-content">
          ${renderTabBar(state)}
          <div class="tab-content">
            ${renderActiveTab(state, findOutcome)}
          </div>
        </main>
      </div>
    </div>`;
}

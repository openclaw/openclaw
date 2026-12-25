import type { WorkboardSessionsColumn } from "@openclaw/workboard-contract";
import type { Page } from "playwright";
import type { ControlUiMockGatewayScenario } from "../test-helpers/control-ui-e2e.ts";
import { installNativePluginMockGateway } from "../test-helpers/control-ui-plugin-e2e.ts";
import { workboardUi } from "../test-helpers/control-ui-workboard-fixture.ts";
import { seedChatSettings } from "./chat-layout-fixtures.test-support.ts";

export function makeWorkingDoneColumns(
  workingDescription = "Active work",
  doneDescription = "Completed work",
): WorkboardSessionsColumn[] {
  return [
    {
      id: "working",
      label: "Working",
      description: workingDescription,
      match: { run: ["active"] },
    },
    { id: "done", label: "Done", description: doneDescription, fallback: true },
  ];
}

export function installEmptyBoard(
  page: Page,
  baseUrl: string,
  board: { id: string },
  columns: WorkboardSessionsColumn[],
  methodResponses?: ControlUiMockGatewayScenario["methodResponses"],
) {
  return installWorkboardPage(page, baseUrl, board.id, {
    "workboard.boards.list": { boards: [board] },
    "workboard.cards.list": { boards: [board], cards: [] },
    "workboard.sessionsBoard.read": { board, columns, sessions: [], people: [] },
    ...methodResponses,
  });
}

export async function installWorkboardPage(
  page: Page,
  baseUrl: string,
  boardId: string,
  methodResponses: ControlUiMockGatewayScenario["methodResponses"],
) {
  const gateway = await installNativePluginMockGateway(page, { ...workboardUi, methodResponses });
  await seedChatSettings(page, baseUrl, {
    railShortcuts: ["route:sessions", `plugin:workboard/board-${boardId}`],
  });
  return gateway;
}

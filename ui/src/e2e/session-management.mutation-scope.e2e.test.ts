import { it, expect } from "vitest";
import { SESSION_LIST_EXCLUDE_SUBAGENT_KEYS } from "../../../packages/gateway-protocol/src/server-capabilities.ts";
import { SIDEBAR_SESSION_ROSTER_LIMIT } from "../../../src/shared/session-list-limits.ts";
import { pauseVirtualClock } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";
import * as ui from "./session-management.compact.test-support.ts";
import {
  controlUiSessionUrl,
  createSessionManagementE2eSuite,
  installMockGateway,
  sessionsListResponse,
  waitForPatch,
} from "./session-management.test-support.ts";
import { chooseSidebarMenuOption, closeSidebarMenu } from "./sidebar-session-menu.test-support.ts";

const suite = createSessionManagementE2eSuite();

suite.define(() => {
  it.each([
    { operation: "rename", filter: "Active" },
    { operation: "batch archive", filter: "Active" },
    { operation: "rename", filter: "All" },
    { operation: "batch archive", filter: "All" },
  ] as const)(
    "keeps $filter rows, pagination, and updates after another agent's $operation settles",
    ({ operation, filter }) =>
      suite.withPage(
        { ...createControlUiE2eContextOptions(), reducedMotion: "reduce" },
        async ({ page }) => {
          await page.clock.install();
          const original = sessionRow("agent:main:rename-cross-agent", "Original name", 3);
          const batch = [original, sessionRow("agent:main:batch-sibling", "Batch sibling", 2)];
          const mainRows = [sessionRow("agent:main:main", "Main", 1), ...batch];
          const pageSize = SIDEBAR_SESSION_ROSTER_LIMIT;
          const researchRows = [
            sessionRow("agent:research:main", "Research", pageSize + 4),
            sessionRow("agent:research:first", "Research first", pageSize + 3),
            sessionRow("agent:research:second", "Research second", 2),
          ];
          const scheduledRows = Array.from({ length: pageSize - 2 }, (_, index) =>
            sessionRow(
              `agent:research:cron:history-${index}`,
              `Scheduled session ${index}`,
              pageSize + 2 - index,
            ),
          );
          const researchInventory = [
            researchRows[0]!,
            researchRows[1]!,
            ...scheduledRows,
            researchRows[2]!,
          ];
          const retainedLimit = researchInventory.length + 1;
          const responseFor = (rows: typeof researchRows) => ({
            cases: [
              ...[pageSize, retainedLimit].map((offset) => ({
                match: { agentId: "research", offset },
                response: ui.sessionPage(rows, offset, pageSize),
              })),
              ...[retainedLimit, retainedLimit + 1].map((limit) => ({
                match: { agentId: "research", limit },
                response: ui.sessionPage(rows, 0, limit),
              })),
              {
                match: { agentId: "research" },
                response: ui.sessionPage(rows, 0, pageSize),
              },
              { response: sessionsListResponse(mainRows) },
            ],
          });
          const gateway = await installMockGateway(page, {
            featureCapabilities: [SESSION_LIST_EXCLUDE_SUBAGENT_KEYS],
            sessions: [...mainRows, ...researchInventory],
            sessionKey: original.key,
            sessionArchiveFiltering: true,
            methodResponses: {
              "agents.list": ui.mainAndResearchAgents,
              "sessions.list": responseFor(researchInventory),
            },
          });
          const sidebar = page.locator("openclaw-app-sidebar");
          const rowFor = ui.sessionRows(sidebar);
          const waitForList = (match: Record<string, unknown>, after?: number) =>
            gateway.waitForRequest("sessions.list", { match, after });
          const countLists = (match: Record<string, unknown>) =>
            ui.requestCount(gateway, "sessions.list", match);
          const emitAndCollect = async (sessionKey: string, reason: "create" | "update") => {
            await pauseVirtualClock(page);
            await gateway.emitGatewayEvent("sessions.changed", {
              sessionKey,
              agentId: "research",
              reason,
            });
            await page.clock.fastForward(5_001);
            await page.clock.resume();
          };

          const selectResearchAgent = () => ui.switchAgent(sidebar, "Research");
          let researchHistory: { url: string; connections: number } | null = null;

          await page.goto(controlUiSessionUrl(suite.server.baseUrl, original.key));
          await ui.visible(rowFor(original.key));

          if (operation === "rename" && filter === "All") {
            const originalUrl = page.url();
            const connections = await ui.requestCount(gateway, "connect");
            await selectResearchAgent();
            const researchPath = new URL(
              controlUiSessionUrl(suite.server.baseUrl, researchRows[0]!.key),
            ).pathname;
            await page.waitForURL(
              (url) =>
                (url.pathname === researchPath || url.pathname.startsWith(`${researchPath}/`)) &&
                url.search === "",
            );
            await ui.visible(rowFor(researchRows[1]!.key));
            researchHistory = { url: page.url(), connections };
            await page.goBack();
            await page.waitForURL(originalUrl);
            await ui.visible(rowFor(original.key));
          }
          if (filter === "All") {
            if (operation === "rename") {
              await gateway.deferNext("sessions.list", { agentId: "main", archived: "all" });
            }
            await chooseSidebarMenuOption(page, "Status", filter);
            await closeSidebarMenu(page);
            await waitForList({ agentId: "main", archived: "all" });
          }
          const method = operation === "rename" ? "sessions.patch" : "sessions.patchMany";
          await gateway.deferNext(method);
          if (operation === "rename") {
            if (filter === "All") {
              await rowFor(original.key).click({ button: "right" });
              await ui.menuItem(page, "Rename…").click();
            } else {
              await ui.button(page, "Rename session Original name").click();
            }
            const input = page.locator(
              filter === "All"
                ? 'openclaw-modal-dialog[label="Rename session"] input'
                : ".chat-pane__session-title-input",
            );
            await input.fill("Renamed original");
            await input.press("Enter");
            const request = await waitForPatch(
              gateway,
              (params) => params.label === "Renamed original",
            );
            expect(request.params).toMatchObject({
              key: original.key,
              expectedSessionId: original.sessionId,
            });
            if (filter === "All") {
              await gateway.resolveDeferred("sessions.list");
            }
          } else {
            for (const row of batch) {
              await rowFor(row.key).click({ modifiers: ["Alt"] });
            }
            await rowFor(original.key).click({ button: "right" });
            await ui.visible(ui.menuItem(page.locator("openclaw-session-menu"), "Archive 2"));
            await page.keyboard.press("A");
            await ui.closeArchiveUndoToast(page);
            const request = await gateway.waitForRequest(method);
            expect(request.params).toMatchObject({
              patch: { archived: true },
              targets: batch.map((row) => ({
                key: row.key,
                agentId: "main",
                expectedSessionId: row.sessionId,
              })),
            });
          }
          if (researchHistory) {
            await page.goForward();
            await page.waitForURL(researchHistory.url);
            expect(await gateway.getRequests("connect")).toHaveLength(researchHistory.connections);
          } else {
            await selectResearchAgent();
          }
          await ui.visible(rowFor(researchRows[1]!.key));
          const loadMore = ui.button(
            sidebar.locator(".sidebar-session-pagination--roster"),
            "Load more sessions",
          );
          await ui.visible(loadMore);

          const listsBefore = await countLists({
            agentId: "main",
            includeGlobal: true,
          });
          await gateway.deferNext("sessions.list", { agentId: "main", includeGlobal: true });
          const filteredMatch = { agentId: "research", archived: "all" };
          const refreshMatch = {
            ...filteredMatch,
            excludeSubagentKeys: true,
            includeDerivedTitles: true,
            includeLastMessage: true,
          };
          const filteredReadsBefore = await countLists(filteredMatch);
          await gateway.resolveDeferred(method);
          await waitForList({ agentId: "main", includeGlobal: true }, listsBefore);
          await gateway.resolveDeferred("sessions.list");
          if (researchHistory) {
            await page
              .locator('openclaw-modal-dialog[label="Rename session"]')
              .waitFor({ state: "hidden" });
            expect(await gateway.getRequests("connect")).toHaveLength(researchHistory.connections);
          }
          if (filter === "All") {
            expect(await gateway.getRequests("sessions.list", filteredMatch)).toHaveLength(
              filteredReadsBefore,
            );
          }
          await ui.visible(rowFor(researchRows[1]!.key));
          const newRow = sessionRow(
            "agent:research:new-after-completion",
            "Research new after completion",
            pageSize + 5,
          );
          await gateway.setMethodResponse(
            "sessions.list",
            responseFor([newRow, ...researchInventory]),
          );
          const researchMatch = {
            agentId: "research",
            ...(filter === "All" ? { archived: "all" } : {}),
          };
          const readsBeforeEvent = await countLists(researchMatch);
          await emitAndCollect(newRow.key, "create");
          await waitForList(researchMatch, readsBeforeEvent);
          await ui.visible(rowFor(newRow.key));

          const failures = filter === "All" ? 0 : operation === "rename" ? 1 : 2;
          let interrupted = 0;
          if (failures) {
            await page.route(
              controlUiE2eBuiltModuleRequest("ui/src/components/app-sidebar-session-paging.ts"),
              async (route) => {
                interrupted++;
                await route.abort("connectionrefused");
              },
              { times: failures },
            );
          }
          if (failures === 2) {
            await loadMore.click();
            await ui.visible(page.locator(".app-toast--error").filter({ hasText: "Try again." }));
          }
          await loadMore.click();
          await waitForList({ agentId: "research", offset: pageSize });
          await ui.visible(rowFor(researchRows[2]!.key));
          expect(interrupted).toBe(failures);

          await ui.switchAgent(sidebar, "Main");
          if (operation === "rename") {
            await ui.expectText(rowFor(original.key), "Renamed original");
          } else if (filter === "Active") {
            await ui.expectCount(rowFor(original.key), 0);
          } else {
            await ui.visible(rowFor(original.key));
          }
          const olderRow = sessionRow("agent:research:older", "Research older conversation", 1);
          const returnedResearchRows = [newRow, ...researchInventory, olderRow];
          await gateway.setMethodResponse("sessions.list", responseFor(returnedResearchRows));
          await gateway.emitGatewayEvent("sessions.changed", {
            sessionKey: olderRow.key,
            agentId: "research",
            reason: "create",
          });
          const returnMatch = {
            ...researchMatch,
            ...(filter === "Active" ? { excludeSubagentKeys: true } : {}),
          };
          const readsBeforeReturn = await countLists(returnMatch);
          await selectResearchAgent();
          await ui.visible(rowFor(newRow.key));
          const returnedList = await waitForList(returnMatch, readsBeforeReturn);
          expect(returnedList.params).toMatchObject({
            limit: filter === "All" ? pageSize : retainedLimit,
          });
          await ui.expectCount(rowFor(olderRow.key), 0);
          await loadMore.click();
          if (filter === "All" && operation === "rename") {
            await ui.visible(rowFor(researchRows[2]!.key));
            await ui.visible(rowFor(olderRow.key));

            const readsBeforeInvalidation = await countLists(refreshMatch);
            await emitAndCollect(newRow.key, "update");
            const refresh = await waitForList(refreshMatch, readsBeforeInvalidation);
            expect(refresh.params).not.toHaveProperty("offset");
            expect(refresh.params).toMatchObject({ limit: retainedLimit + 1 });
            await ui.expectCount(
              sidebar.locator('.sidebar-session-pagination--roster > button[aria-busy="true"]'),
              0,
            );
          }
          await ui.visible(rowFor(researchRows[2]!.key));
          await ui.visible(rowFor(olderRow.key));
          if (filter === "All" && operation === "rename") {
            await ui.visible(rowFor(researchRows[1]!.key));
            const readsBeforeRemoval = await countLists(refreshMatch);
            await gateway.setMethodResponse(
              "sessions.list",
              responseFor(returnedResearchRows.filter((row) => row.key !== researchRows[1]!.key)),
            );
            await emitAndCollect(newRow.key, "update");
            const refresh = await waitForList(refreshMatch, readsBeforeRemoval);
            expect(refresh.params).toMatchObject({ limit: retainedLimit + 1 });
            await rowFor(researchRows[1]!.key).waitFor({ state: "hidden" });
            await ui.visible(rowFor(researchRows[2]!.key));
            await ui.visible(rowFor(olderRow.key));
          }
        },
      ),
  );
});

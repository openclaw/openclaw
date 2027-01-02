/* @vitest-environment jsdom */
import { createMemo } from "solid-js";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { canReloadControlUiDocument } from "../../app/document-reload-guard.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import {
  agentsList,
  agentsRouteData,
  gateway,
  ownedAgentsContext,
  snapshot,
  createAgentsPage,
  emitGatewaySnapshot,
} from "./agents-page.test-support.ts";
import { Agents } from "./view.tsx";

it.each([
  "file tabs",
  "update",
  "two agents",
  "empty draft",
  "external update",
  "missing file",
  "matching external update",
  "pending save",
  "pending reconnect",
  "connection replacement",
  "reconnect",
])("retains an unsaved file edit across %s", async (transition) => {
  const roster = { ...agentsList, agents: [{ id: "main" }, { id: "research" }] };
  let mainMissing = transition === "missing file";
  const fileList = (agentId: string) => ({
    agentId,
    workspace: `/tmp/${agentId}`,
    files: ["AGENTS.md", "SOUL.md"].map((name) => ({
      name,
      path: `/tmp/${agentId}/${name}`,
      missing: agentId === "main" && name === "AGENTS.md" && mainMissing,
      expectedAbsent: true,
    })),
  });
  let mainContent = mainMissing ? "" : "main AGENTS.md saved";
  let mainHash = "a".repeat(64);
  const draft = transition === "empty draft" ? "" : "unsaved local instructions";
  const pendingSave = createDeferred();
  const request = vi.fn(
    async (
      method: string,
      params: {
        agentId: string;
        name: string;
        content?: string;
        expectedHash?: string;
        expectedMissing?: true;
      },
    ) => {
      if (method === "agents.list") {
        return roster;
      }
      if (method === "agents.files.list") {
        return fileList(params.agentId);
      }
      if (method === "agents.files.set") {
        if (params.expectedMissing ? !mainMissing : params.expectedHash !== mainHash) {
          throw gatewayRequestError("INVALID_REQUEST", "File changed on disk", {
            details: { type: "agent_file_conflict" },
          });
        }
        mainContent = params.content ?? "";
        if (transition === "pending save" || transition === "pending reconnect") {
          mainHash = "c".repeat(64);
          await pendingSave.promise;
        }
      } else if (method !== "agents.files.get") {
        throw new Error(`Unexpected method ${method}`);
      }
      return {
        agentId: params.agentId,
        workspace: `/tmp/${params.agentId}`,
        file: {
          name: params.name,
          path: `/tmp/${params.agentId}/${params.name}`,
          missing: params.agentId === "main" && params.name === "AGENTS.md" && mainMissing,
          content:
            params.agentId === "main" && params.name === "AGENTS.md"
              ? mainContent
              : `${params.agentId} ${params.name} saved`,
          hash: params.agentId === "main" && mainMissing ? undefined : mainHash,
        },
      };
    },
  );
  const client = { request } as unknown as GatewayBrowserClient;
  const connected = {
    ...snapshot(client),
    hello: gatewayHelloForMethods(["agents.files.list", "agents.files.get", "agents.files.set"]),
  };
  const currentGateway = gateway(connected);
  const baseContext = await ownedAgentsContext(currentGateway);
  const selection = baseContext.settingsAgentSelection;
  const context = {
    ...baseContext,
    basePath: "",
    settingsAgentSelection: selection,
    runtimeConfig: {
      state: { configForm: {}, configSnapshot: {} },
      subscribe: () => () => undefined,
    },
    navigation: { snapshot: { pinnedAgentIds: [] }, subscribe: () => () => undefined },
  } as unknown as ApplicationContext;
  const page = createAgentsPage(
    context,
    agentsRouteData(currentGateway, roster, "main", selection),
  );
  const mounted = mountSolid(() => {
    const props = createMemo(() => page.read());
    return <Agents {...props()} />;
  });
  const { container } = mounted;
  const textarea = () => {
    const input = container.querySelector<HTMLTextAreaElement>(".agent-file-textarea");
    expect(input).not.toBeNull();
    return input!;
  };
  const settle = async () => {
    await vi.waitFor(() => {
      expect(
        page.read().readData().agentFileEditors[page.read().readData().agentFileActive ?? ""]
          ?.content,
      ).toBeDefined();
      expect(page.read().readData().agentFilesList?.agentId).toBe(selection.state.selectedId);
      expect(page.read().readData().agentFilesLoading).toBe(false);
      const data = page.read().readData();
      const editor = data.agentFileEditors[data.agentFileActive ?? ""];
      expect(container.querySelector<HTMLTextAreaElement>(".agent-file-textarea")?.value).toBe(
        editor?.draft ?? editor?.content,
      );
      expect(
        container.querySelector<HTMLButtonElement>(
          '.agent-file-tabs [role="tab"][aria-selected="true"]',
        )?.disabled,
      ).toBe(false);
    });
  };
  const tab = (name: string) => {
    const target = container.querySelector<HTMLButtonElement>(
      `.agent-file-tabs [role="tab"][data-tab-value="${name}"]`,
    );
    expect(target).not.toBeNull();
    target!.click();
  };
  const save = () => {
    const button = container.querySelector<HTMLButtonElement>(".agent-file-actions .primary");
    expect(button).not.toBeNull();
    return button!;
  };
  try {
    await settle();
    expect(textarea().value).toBe(mainContent);
    const editor = textarea();
    expect(editor.disabled).toBe(false);
    expect(canReloadControlUiDocument()).toBe(true);
    editor.value = draft;
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    expect(textarea().value).toBe(draft);
    await vi.waitFor(() => expect(save().disabled).toBe(false));
    expect(canReloadControlUiDocument()).toBe(false);
    if (transition === "update") {
      expect(canReloadControlUiDocument(false, "required-update")).toBe(false);
      emitGatewaySnapshot(currentGateway, { ...connected, phase: "reload-required", hello: null });
      await vi.waitFor(() =>
        expect(
          document.querySelector<HTMLTextAreaElement>(".oc-dialog textarea[readonly]")?.value,
        ).toBe(draft),
      );
      expect(canReloadControlUiDocument(false, "required-update")).toBe(false);
      emitGatewaySnapshot(currentGateway, connected);
      await settle();
    } else if (transition === "file tabs") {
      tab("SOUL.md");
      await settle();
      expect(textarea().value).toBe("main SOUL.md saved");
      expect(canReloadControlUiDocument(false, "refused-handshake")).toBe(false);
      tab("AGENTS.md");
      await settle();
    } else if (transition !== "reconnect") {
      if (transition === "pending save" || transition === "pending reconnect") {
        save().click();
        await vi.waitFor(() => {
          expect(request).toHaveBeenCalledWith("agents.files.set", {
            agentId: "main",
            name: "AGENTS.md",
            content: draft,
            expectedWorkspace: "/tmp/main",
            expectedHash: "a".repeat(64),
          });
          expect(save().textContent).toContain("Saving");
          expect(save().getAttribute("aria-disabled")).toBe("true");
        });
        save().click();
        expect(request.mock.calls.filter(([method]) => method === "agents.files.set")).toHaveLength(
          1,
        );
        await new Promise((resolve) => {
          setTimeout(resolve, 0);
        });
      }
      if (transition === "pending reconnect") {
        emitGatewaySnapshot(currentGateway, { ...connected, phase: "reconnecting" });
        emitGatewaySnapshot(currentGateway, connected);
        await settle();
        expect(save().textContent).not.toContain("Saving");
        expect(textarea().disabled).toBe(false);
        expect(textarea().value).toBe(draft);
        pendingSave.resolve();
        return;
      }
      selection.set("research");
      await settle();
      expect(textarea().value).toBe("research AGENTS.md saved");
      if (transition === "two agents") {
        expect(canReloadControlUiDocument()).toBe(false);
        const second = textarea();
        second.value = "research changes";
        second.dispatchEvent(new Event("input", { bubbles: true }));
        await vi.waitFor(() => expect(save().disabled).toBe(false));
        expect(canReloadControlUiDocument(false, "required-update")).toBe(false);
        await vi.waitFor(() =>
          expect(
            Array.from(
              document.querySelectorAll<HTMLTextAreaElement>(".oc-dialog textarea[readonly]"),
              (field) => [field.labels?.[0]?.textContent?.trim(), field.value],
            ),
          ).toEqual(
            expect.arrayContaining([
              ["main / AGENTS.md", draft],
              ["research / AGENTS.md", "research changes"],
            ]),
          ),
        );
        return;
      }
      if (transition === "pending save") {
        expect(save().textContent).not.toContain("Saving");
        expect(textarea().disabled).toBe(false);
        pendingSave.resolve();
        await request.mock.results.find(
          (_, index) => request.mock.calls[index]?.[0] === "agents.files.set",
        )?.value;
        expect(textarea().value).toBe("research AGENTS.md saved");
      }
      if (
        transition === "external update" ||
        transition === "missing file" ||
        transition === "matching external update"
      ) {
        mainContent = transition === "matching external update" ? draft : "changed on disk";
        mainHash = "b".repeat(64);
        mainMissing = false;
      } else if (transition === "connection replacement") {
        mainContent = "replacement Gateway instructions";
        const replacement = { request } as unknown as GatewayBrowserClient;
        emitGatewaySnapshot(currentGateway, { ...connected, client: replacement });
        await settle();
      }
      selection.set("main");
      await settle();
    } else {
      emitGatewaySnapshot(currentGateway, { ...connected, phase: "reconnecting" });
      emitGatewaySnapshot(currentGateway, connected);
      await settle();
    }
    expect(textarea().value).toBe(transition === "connection replacement" ? mainContent : draft);
    if (transition !== "pending save") {
      expect(request.mock.calls.some(([method]) => method === "agents.files.set")).toBe(false);
    } else {
      expect(save().disabled).toBe(true);
    }
    if (transition === "external update" || transition === "missing file") {
      expect(page.read().readData().agentFileEditors["AGENTS.md"]?.content).toBe("changed on disk");
      save().click();
      await vi.waitFor(() => {
        expect(container.textContent).toContain("File changed on disk");
      });
      expect(request).toHaveBeenLastCalledWith("agents.files.set", {
        agentId: "main",
        name: "AGENTS.md",
        content: draft,
        expectedWorkspace: "/tmp/main",
        ...(transition === "missing file"
          ? { expectedMissing: true }
          : { expectedHash: "a".repeat(64) }),
      });
      selection.set("research");
      await settle();
      selection.set("main");
      await settle();
      expect(textarea().value).toBe(draft);
      expect(container.querySelector(".callout.danger")?.textContent).toContain("Overwrite");
    } else if (transition === "matching external update") {
      expect(save().disabled).toBe(true);
      const next = textarea();
      next.value = "next edit";
      next.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.waitFor(() => expect(save().disabled).toBe(false));
      save().click();
      await vi.waitFor(() =>
        expect(page.read().readData().agentFileEditors["AGENTS.md"]?.content).toBe("next edit"),
      );
      expect(save().disabled).toBe(true);
      expect(request).toHaveBeenLastCalledWith("agents.files.set", {
        agentId: "main",
        name: "AGENTS.md",
        content: "next edit",
        expectedWorkspace: "/tmp/main",
        expectedHash: "b".repeat(64),
      });
    }
  } finally {
    pendingSave.resolve();
    page.dispose();
    mounted.unmount();
  }
  expect(canReloadControlUiDocument()).toBe(true);
});

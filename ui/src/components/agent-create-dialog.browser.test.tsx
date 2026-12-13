import { cleanup, render } from "@solidjs/testing-library";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { ApplicationContext } from "../app/context.ts";
import "../styles.css";
import { AgentCreateDialog } from "./agent-create-dialog.tsx";
import "./modal-dialog.tsx";

afterEach(() => {
  cleanup();
  document.documentElement.style.removeProperty("--control-ui-text-scale");
});

it.each([320, 1024])(
  "fits the agent creation form to its centered modal at %s px",
  async (width) => {
    await page.viewport(width, 768);
    // The initial picker only reads the roster; no Gateway action is invoked.
    const context = {
      basePath: "/workbench",
      agents: { state: { agentsList: null } },
    } as ApplicationContext;
    const view = render(() => (
      <AgentCreateDialog context={context} onCancel={() => {}} onCreate={() => {}} />
    ));
    const form = view.container.querySelector<HTMLElement>(".agent-create-dialog")!;
    await expect.element(page.getByRole("heading", { name: "New agent" })).toBeVisible();
    await expect.element(page.getByPlaceholder("Name your agent")).toHaveFocus();
    const close = page.getByRole("button", { name: "Close", exact: true });
    const headerWithoutTemplates = form.querySelector<HTMLElement>(".oc-dialog__header")!;
    await expect
      .poll(
        () =>
          headerWithoutTemplates.getBoundingClientRect().right -
          close.element().getBoundingClientRect().right,
      )
      .toBeCloseTo(Number.parseFloat(getComputedStyle(headerWithoutTemplates).paddingInlineEnd), 1);
    const baselineHeader = headerWithoutTemplates.offsetHeight;
    const baselineHeight = form.offsetHeight;
    document.documentElement.style.setProperty("--control-ui-text-scale", "1.5");
    const scaledHeader = headerWithoutTemplates.offsetHeight;
    document.documentElement.style.removeProperty("--control-ui-text-scale");
    await expect
      .element(page.getByRole("link", { name: "Browse templates" }))
      .not.toBeInTheDocument();
    view.unmount();
    const onBrowseTemplates = vi.fn();
    const onCreate = vi.fn();
    const withTemplates = render(() => (
      <AgentCreateDialog
        context={context}
        onBrowseTemplates={onBrowseTemplates}
        onCancel={() => {}}
        onCreate={onCreate}
      />
    ));
    const link = page.getByRole("link", { name: "Browse templates" });
    const name = page.getByPlaceholder("Name your agent");
    await expect.element(name).toHaveFocus();
    await expect.element(link).toHaveAttribute("href", "/workbench/templates");
    const nextForm = withTemplates.container.querySelector<HTMLElement>(".agent-create-dialog")!;
    const header = nextForm.querySelector<HTMLElement>(".oc-dialog__header")!;
    const titleBox = header.querySelector("h2")!.getBoundingClientRect();
    const linkBox = link.element().getBoundingClientRect();
    const closeBox = close.element().getBoundingClientRect();
    expect(titleBox.right).toBeLessThanOrEqual(linkBox.left);
    expect(linkBox.right).toBeLessThanOrEqual(closeBox.left);
    expect(closeBox.right).toBeLessThanOrEqual(header.getBoundingClientRect().right);
    expect(header.offsetHeight).toBe(baselineHeader);
    expect(nextForm.offsetHeight).toBe(baselineHeight);
    // Wider text, as with a fallback font, clips the action; the title keeps its line.
    document.documentElement.style.setProperty("--control-ui-text-scale", "1.5");
    const title = header.querySelector("h2")!;
    expect(header.offsetHeight).toBe(scaledHeader);
    expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth);
    expect(title.getBoundingClientRect().right).toBeLessThanOrEqual(
      link.element().getBoundingClientRect().left,
    );
    document.documentElement.style.removeProperty("--control-ui-text-scale");
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    await expect.element(close).toHaveFocus();
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    await expect.element(link).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(onBrowseTemplates).toHaveBeenCalledOnce();
    expect(onCreate).not.toHaveBeenCalled();
    const shell = nextForm.closest("dialog")!;
    await expect
      .poll(() => {
        const bounds = nextForm.getBoundingClientRect();
        return Math.abs(bounds.left + bounds.width / 2 - innerWidth / 2);
      })
      .toBeLessThanOrEqual(1);
    expect(nextForm.getBoundingClientRect().width).toBeCloseTo(
      shell.getBoundingClientRect().width,
      1,
    );
  },
);

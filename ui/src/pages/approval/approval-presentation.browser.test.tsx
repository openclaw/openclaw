import { afterEach, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import type { PendingApprovalSnapshot } from "../../../../packages/gateway-protocol/src/index.js";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { resolveRenderedColors, type RenderedColor } from "../../test-helpers/rendered-colors.ts";
import { ApprovalContent } from "./approval-presentation.tsx";
import "../../styles/base.css";
import "../../styles/components.css";
import "../../styles/approval.css";

const root = document.documentElement;
const originalAttributes = ["data-theme", "data-theme-mode"].map(
  (name) => [name, root.getAttribute(name)] as const,
);
let unmount: (() => void) | undefined;

afterEach(() => {
  unmount?.();
  unmount = undefined;
  for (const [name, value] of originalAttributes) {
    if (value === null) {
      root.removeAttribute(name);
    } else {
      root.setAttribute(name, value);
    }
  }
});

function luminance(color: RenderedColor) {
  expect(color.alpha).toBe(1);
  const linear = (channel: number) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(color.red) + 0.7152 * linear(color.green) + 0.0722 * linear(color.blue);
}

function mountApproval(warningText?: string, always = false, loginCwd?: string) {
  const resolveApproval = vi.fn(async () => {});
  const approval: PendingApprovalSnapshot = {
    id: "exec:readable-approval",
    urlPath: "/approve/exec%3Areadable-approval",
    status: "pending",
    createdAtMs: 1_000,
    expiresAtMs: 60_000,
    presentation: {
      kind: "exec",
      commandText: "printf safe",
      warningText,
      allowedDecisions: always ? ["allow-once", "allow-always", "deny"] : ["allow-once", "deny"],
    },
  };
  const view = mountSolid(() => (
    <ApprovalContent
      approval={approval}
      page={{
        read: () => ({
          resolutionOrigin: "observed",
          requestError: null,
          loginCwd,
          pluginReviewEvidence: null,
          systemAgentEvidence: null,
          systemAgentEvidenceUnavailable: false,
        }),
        setHeading: () => {},
        canDecide: () => true,
        hasGatewayConnection: () => true,
        resolvingDecision: () => null,
        resolveApproval,
      }}
      retry={() => null}
    />
  ));
  unmount = view.unmount;
  return { view, resolveApproval };
}

it.each([true, false])(
  "matches the repeat notice to the visible choice (%s) and preserves literal warnings",
  (always) => {
    const notice =
      "The same command can behave differently if your shell configuration changes. This approval covers both the command shown and anything your shell runs automatically at startup.\n\nAlways allow lets this agent repeat the exact command on this host without asking again, even if what runs at startup changes.";
    const extra = "<b>Always allow</b>";
    const { view } = mountApproval(notice + "\n" + extra, always);
    const warning = view.getByRole("note");
    expect(warning.textContent).toBe((always ? notice : notice.split("\n\n")[0]) + "\n" + extra);
    expect(warning.querySelector("strong")?.textContent).toBe(always ? "Always allow" : undefined);
    expect(warning.querySelector("b")).toBeNull();
  },
);

it("shows repeated and trailing spaces in a login directory", () => {
  const cwd = "/work/report  dev ";
  const { view } = mountApproval(undefined, false, cwd);
  const directory = view.getByText(/report/);
  const quoted = JSON.stringify(cwd);
  expect(directory.textContent).toBe(quoted);
  const range = document.createRange();
  for (const offset of [quoted.indexOf("  ") + 1, quoted.lastIndexOf(" ")]) {
    range.setStart(directory.firstChild!, offset);
    range.setEnd(directory.firstChild!, offset + 1);
    expect(range.getBoundingClientRect().width).toBeGreaterThan(1);
  }
});

it("leaves other warning text alone", () => {
  const warning = "Check the details.\n\nAlways allow is unavailable.";
  const { view } = mountApproval(warning);
  expect(view.getByRole("note").textContent).toBe(warning);
  expect(view.getByRole("note").querySelector("strong")).toBeNull();
});

it.each(["light", "dark"] as const)("keeps Allow once readable in %s mode", async (mode) => {
  root.dataset.theme = mode;
  root.dataset.themeMode = mode;
  const { view, resolveApproval } = mountApproval();
  const allow = view.getByRole("button", { name: "Allow once" });
  await expect.element(allow).toBeEnabled();
  const style = getComputedStyle(allow);
  const colors = resolveRenderedColors({
    foreground: style.color,
    background: style.backgroundColor,
  });
  const [foreground, background] = [luminance(colors.foreground!), luminance(colors.background!)];
  expect(
    (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05),
  ).toBeGreaterThanOrEqual(4.5);
  await userEvent.click(allow);
  expect(resolveApproval).toHaveBeenCalledExactlyOnceWith("allow-once");
});

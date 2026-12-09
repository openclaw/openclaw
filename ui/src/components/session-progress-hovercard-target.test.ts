/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD } from "../../../src/gateway/control-ui-contract.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import { notifyGitHubPreviewConnectionChanged } from "../lib/github-preview-connection.ts";
import { sessionProgressCardsForGateway } from "../lib/session-progress-cards.ts";
import { getRenderedModalDialog, installDialogPolyfill } from "../test-helpers/modal-dialog.ts";
import { flush, waitForSolid } from "../test-helpers/solid-settle.ts";
import { sessionProgressHoverTargetFromEvent } from "./session-progress-hovercard-target.ts";
import { createHovercard } from "./session-progress-hovercard.test-support.ts";

function mountHovercard(sessionKey = "global", holdProgress = false) {
  const h = createHovercard({ sessionKey, holdProgress });
  document.body.append(h.provider);
  flush();
  return h;
}

const getPortal = () => document.querySelector(".session-progress-hovercard");
const portalText = () => getPortal()?.textContent;

const expectPortalText = (text: string) => waitForSolid(() => expect(portalText()).toContain(text));

function matchPointer(tag: string, className: string, pointerType = "") {
  const host = document.body.appendChild(document.createElement("div"));
  const candidate = host.appendChild(document.createElement(tag));
  candidate.className = className;
  candidate.dataset.sessionKey = "agent:main:other-session";
  let matched: HTMLElement | null = null;
  host.addEventListener("pointerover", (event) => {
    matched = sessionProgressHoverTargetFromEvent(event);
  });
  candidate
    .appendChild(document.createElement("span"))
    .dispatchEvent(new PointerEvent("pointerover", { bubbles: true, composed: true, pointerType }));
  return { matched, candidate };
}

afterEach(async () => {
  document.body.replaceChildren();
  await Promise.resolve();
  flush();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("sessionProgressHoverTargetFromEvent", () => {
  it.each([
    ["a chat link", "a", "markdown-session-link", "", true],
    ["a sidebar row", "div", "sidebar-recent-session", "", true],
    ["unrelated data", "button", "custom-session-control", "", false],
    ["touch input", "div", "sidebar-recent-session", "touch", false],
  ] as const)(
    "matches nested targets only for supported input: %s",
    (_label, tag, className, pointer, accepts) => {
      const { matched, candidate } = matchPointer(tag, className, pointer);
      expect(matched).toBe(accepts ? candidate : null);
    },
  );
});

describe("session progress hovercard ownership", () => {
  it("reads row facts through its shell callback without a descendant sidebar", async () => {
    vi.useFakeTimers();
    const harness = createHovercard({
      sessionKey: "agent:research:main",
      triggerKind: "markdown",
      rowDetails: { label: "Referenced session facts" },
    });
    harness.provider.querySelector("openclaw-app-sidebar")!.remove();
    document.body.append(harness.provider);
    flush();
    await harness.focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(portalText()).toContain("Referenced session facts");
  });

  it.each([
    [
      "rate-limited",
      "GitHub is limiting requests. Pull request status may be out of date until the limit resets.",
    ],
    [
      "unavailable",
      "Couldn’t refresh pull request status. If you have a pull request link, check GitHub for the latest.",
    ],
  ] as const)(
    "updates a held hovercard when only PR lookup status becomes %s",
    async (status, warning) => {
      vi.useFakeTimers();
      const harness = mountHovercard("agent:research:main");
      await harness.focus();
      await vi.advanceTimersByTimeAsync(0);
      const portal = getPortal();
      expect(portal?.textContent).toContain("research progress");
      harness.emitPullRequestStatus("ready");
      flush();
      expect(portal?.querySelector('.session-hovercard__more[role="status"]')).toBeNull();

      harness.emitPullRequestStatus(status);
      flush();
      expect(
        portal?.querySelector('.session-hovercard__more[role="status"]')?.textContent?.trim(),
      ).toBe(warning);
      harness.emitPullRequestStatus("ready");
      flush();
      expect(portal?.querySelector('.session-hovercard__more[role="status"]')).toBeNull();
      expect(getPortal()).toBe(portal);
    },
  );

  it("updates location facts in a held hovercard", async () => {
    vi.useFakeTimers();
    const harness = mountHovercard("agent:research:main");
    harness.updateRow({ placementProviderId: "cloud-a", placementProfileId: "standard" });
    await harness.focus();
    await vi.advanceTimersByTimeAsync(0);
    const portal = getPortal();
    expect(portal?.textContent).toContain("cloud-a · standard");

    harness.updateRow({ placementProfileId: "large" });
    flush();
    expect(portal?.textContent).toContain("cloud-a · large");
    expect(getPortal()).toBe(portal);
  });

  it.each([true, false])(
    "removes denied progress from a held hovercard while retaining transient failures (denied: %s)",
    async (denied) => {
      const sessionKey = "agent:research:main";
      const harness = mountHovercard(sessionKey);
      await harness.focus();
      await expectPortalText("research progress");
      const error = denied
        ? new GatewayRequestError({
            code: "INVALID_REQUEST",
            message: "Participation required",
            details: { code: "SESSION_PARTICIPATION_REQUIRED" },
          })
        : new Error("Temporary connection failure");
      harness.request.mockRejectedValueOnce(error);
      harness.emitProgressChange();
      await waitForSolid(() =>
        expect(sessionProgressCardsForGateway(harness.gateway).getError({ sessionKey })).toBe(
          denied ? "access-denied" : "unavailable",
        ),
      );
      expect(portalText()).toContain("research session");
      if (denied) {
        expect(portalText()).not.toContain("research progress");
      } else {
        expect(portalText()).toContain("research progress");
      }
    },
  );

  it.each([
    ["global", "agent:research:global", "research"],
    ["agent:other:main", "agent:other:main", "other"],
  ])(
    "uses the hovered session owner for progress and PR data: %s",
    async (sessionKey, artifactKey, agentId) => {
      const harness = mountHovercard(sessionKey);
      await harness.focus();
      await waitForSolid(() =>
        expect(harness.request).toHaveBeenCalledWith("progressCard.get", {
          sessionKey,
          ...(sessionKey === "global" ? { agentId } : {}),
        }),
      );
      await waitForSolid(() =>
        expect(harness.request).toHaveBeenCalledWith(
          SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
          expect.objectContaining({ sessionKeys: [artifactKey] }),
          { timeoutMs: 30_000, signal: expect.any(AbortSignal) },
        ),
      );
      expect(portalText()).toContain(`${agentId} progress`);
    },
  );

  it("retires a removed provider while its progress request is pending", async () => {
    const harness = mountHovercard("global", true);
    await harness.focus();
    await waitForSolid(() =>
      expect(harness.request).toHaveBeenCalledWith("progressCard.get", expect.anything()),
    );
    harness.provider.remove();
    await Promise.resolve();
    await harness.releaseProgress();
    flush();
    expect(getPortal()).toBeNull();
    const requests = harness.request.mock.calls.length;
    await harness.focus();
    expect(harness.request).toHaveBeenCalledTimes(requests);
  });

  it("retires an in-flight global hover when the sidebar owner changes", async () => {
    const harness = mountHovercard("global", true);
    await harness.focus();
    await waitForSolid(() =>
      expect(harness.request).toHaveBeenCalledWith("progressCard.get", expect.anything()),
    );
    await expectPortalText("research session");
    harness.select("main");
    expect(getPortal()).toBeNull();
    await harness.focus();
    await expectPortalText("main progress");
    await harness.releaseProgress();
    await waitForSolid(() => expect(portalText()).not.toContain("research progress"));
    expect(harness.request).toHaveBeenCalledWith("progressCard.get", {
      sessionKey: "global",
      agentId: "main",
    });
  });
});

const privatePreviewMethod = "controlUi.sessionGitHubPreviews";
const privateIssue = {
  kind: "issue",
  url: "https://github.com/example/private-repo/issues/41",
  title: "Synthetic private issue",
  state: "open",
  number: 41,
};

function mountPrivatePreview(
  params?: Parameters<typeof createHovercard>[0],
  scopes = ["operator.read"],
) {
  const h = createHovercard({ sessionKey: "agent:research:private-preview", ...params });
  h.updateGateway({
    hello: {
      ...h.gateway.snapshot.hello!,
      auth: { role: "operator", scopes },
      features: {
        methods: [
          "progressCard.get",
          SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
          privatePreviewMethod,
          "sessions.patch",
        ],
      },
    },
  });
  const deferredReads: Array<ReturnType<typeof Promise.withResolvers<unknown>>> = [];
  const originalRequest = h.request.getMockImplementation()!;
  h.request.mockImplementation((method, payload, options) => {
    if (method === privatePreviewMethod) {
      const read = Promise.withResolvers<unknown>();
      deferredReads.push(read);
      return read.promise;
    }
    if (method === "sessions.patch") {
      return Promise.resolve({ ok: true });
    }
    return originalRequest(method, payload, options);
  });
  return {
    ...h,
    deferredReads,
    signal: (index: number) =>
      h.request.mock.calls.filter(([method]) => method === privatePreviewMethod)[index]?.[2]
        ?.signal,
  };
}

describe("foreground sidebar GitHub previews", () => {
  it("lets a writer set, replace, or clear an issue without revealing the existing association", async () => {
    onTestFinished(installDialogPolyfill());
    const h = mountPrivatePreview(
      { rowDetails: { sessionId: "preview-session", sharingRole: "owner" } },
      ["operator.write"],
    );
    await h.mount();
    const inputs = [privateIssue.url, "https://github.com/example/project/issues/42", ""];
    for (const [index, value] of inputs.entries()) {
      await h.focus();
      await waitForSolid(() => expect(h.deferredReads).toHaveLength(index + 1));
      h.deferredReads[index].resolve({ enabled: true, items: [privateIssue] });
      await expectPortalText("Edit GitHub issue link");
      getPortal()!.querySelector("button")!.click();
      await getRenderedModalDialog(document.body);
      expect(getPortal()).toBeNull();
      const input = document.querySelector<HTMLInputElement>(
        'openclaw-modal-dialog input[name="value"]',
      )!;
      expect(input.value).toBe("");
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
      flush();
      document
        .querySelector("openclaw-modal-dialog form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await waitForSolid(() => expect(document.querySelector("openclaw-modal-dialog")).toBeNull());
      expect(h.request).toHaveBeenCalledWith("sessions.patch", {
        key: "agent:research:private-preview",
        agentId: "research",
        expectedSessionId: "preview-session",
        githubIssueUrl: value || null,
      });
    }
  });

  it("makes no background or chat link read and hides disabled and empty results", async () => {
    for (const triggerKind of ["markdown", "sidebar"] as const) {
      const h = mountPrivatePreview({
        triggerKind,
        rowDetails: { sessionId: "read-only-session" },
      });
      await h.mount();
      expect(h.deferredReads).toHaveLength(0);
      await h.focus();
      await expectPortalText("research progress");
      if (triggerKind === "markdown") {
        expect(h.deferredReads).toHaveLength(0);
      } else {
        expect(h.deferredReads).toHaveLength(1);
        expect(h.request).toHaveBeenCalledWith(
          privatePreviewMethod,
          {
            sessionKey: "agent:research:private-preview",
            agentId: "research",
          },
          { signal: expect.any(AbortSignal) },
        );
        h.deferredReads[0].resolve({ enabled: false, items: [privateIssue] });
        await Promise.resolve();
        flush();
        expect(portalText()).not.toMatch(
          /GitHub previews|Synthetic private issue|Edit GitHub issue link/,
        );
        h.trigger.click();
        await h.focus();
        await waitForSolid(() => expect(h.deferredReads).toHaveLength(2));
        h.deferredReads[1].resolve({ enabled: true, items: [] });
        await Promise.resolve();
        flush();
        expect(portalText()).not.toMatch(
          /GitHub previews|Synthetic private issue|Edit GitHub issue link/,
        );
      }
      h.provider.remove();
      await Promise.resolve();
      flush();
    }
  });

  it.each(["local", "gateway"])(
    "removes private items on close and ignores a stale response after %s GitHub invalidation",
    async (source) => {
      const h = mountPrivatePreview();
      await h.mount();
      await h.focus();
      await waitForSolid(() => expect(h.deferredReads).toHaveLength(1));
      h.deferredReads[0].resolve({ enabled: true, items: [privateIssue] });
      await expectPortalText(privateIssue.title);
      expect(
        getPortal()
          ?.querySelector('a[href="' + privateIssue.url + '"]')
          ?.getAttribute("aria-label"),
      ).toBe("Open issue example/private-repo#41: Synthetic private issue, Open");
      h.trigger.click();
      expect(document.querySelector('a[href="' + privateIssue.url + '"]')).toBeNull();
      expect(h.signal(0)?.aborted).toBe(true);
      await h.focus();
      await waitForSolid(() => expect(h.deferredReads).toHaveLength(2));
      if (source === "local") {
        notifyGitHubPreviewConnectionChanged(h.gateway.snapshot.client!);
      } else {
        h.emitGatewayEvent("users.github.previews.changed");
      }
      expect(h.signal(1)?.aborted).toBe(true);
      await h.focus();
      await waitForSolid(() => expect(h.deferredReads).toHaveLength(3));
      h.deferredReads[1].resolve({ enabled: true, items: [privateIssue] });
      h.deferredReads[2].resolve({ enabled: true, items: [] });
      await Promise.resolve();
      flush();
      expect(getPortal()).not.toBeNull();
      expect(portalText()).not.toContain(privateIssue.title);
    },
  );

  it.each([
    "reconnect",
    "profile change",
    "client change",
    "session read denial",
    "remote GitHub change",
  ])("retires already shown private data on %s", async (reason) => {
    const h = mountPrivatePreview();
    await h.mount();
    await h.focus();
    await waitForSolid(() => expect(h.deferredReads).toHaveLength(1));
    h.deferredReads[0].resolve({ enabled: true, items: [privateIssue] });
    await expectPortalText(privateIssue.title);
    if (reason === "reconnect") {
      h.updateGateway({ phase: "reconnecting" });
    } else if (reason === "profile change") {
      h.updateGateway({ selfUser: { id: "other-profile" } });
    } else if (reason === "client change") {
      h.updateGateway({ client: mountPrivatePreview().gateway.snapshot.client });
    } else if (reason === "remote GitHub change") {
      h.emitGatewayEvent("users.github.previews.changed");
      expect(getPortal()).toBeNull();
    } else {
      h.request.mockRejectedValueOnce(
        new GatewayRequestError({
          code: "INVALID_REQUEST",
          message: "Participation required",
          details: { code: "SESSION_PARTICIPATION_REQUIRED" },
        }),
      );
      h.emitProgressChange();
    }
    await waitForSolid(() => expect(getPortal()).toBeNull());
    expect(h.signal(0)?.aborted).toBe(true);
  });
});

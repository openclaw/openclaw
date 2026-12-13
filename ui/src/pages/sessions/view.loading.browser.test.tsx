import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  buildProps,
  buildResult,
  disposeSessionViews,
  renderSessionsView,
} from "./view.test-support.tsx";
import baseStyles from "../../styles/base.css?inline";
import sessionStyles from "../../styles/sessions.css?inline";

it.each(["date", "none"] as const)(
  "keeps the first Sessions row steady with Group by %s",
  async (groupBy) => {
    const container = document.createElement("div");
    const styles = document.createElement("style");
    styles.textContent = baseStyles + sessionStyles;
    document.head.append(styles);
    document.body.append(container);
    onTestFinished(() => {
      disposeSessionViews();
      container.remove();
      styles.remove();
    });

    const result = buildResult({ key: "agent:main:incident-review", kind: "direct" });
    const props = { ...buildProps(result), groupBy };
    const roster = Promise.withResolvers<null>();
    onTestFinished(() => roster.resolve(null));

    renderSessionsView(
      { ...props, result: null, roster: roster.promise, loading: true },
      container,
    );
    const placeholder = await vi.waitFor(() =>
      expectDefined(container.querySelector(".session-row--skeleton"), "loading row"),
    );
    const before = placeholder.getBoundingClientRect();

    roster.resolve(null);
    renderSessionsView(props, container);
    const row = await vi.waitFor(() =>
      expectDefined(container.querySelector(".session-list__rows .session-row"), "ready row"),
    );
    expect(row.getBoundingClientRect().top).toBe(before.top);
  },
);

import { expectDefined } from "@openclaw/normalization-core";
import { createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.ts";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import { projectSidebarSession } from "./app-sidebar-session-navigation.test-support.ts";
import "../test-helpers/load-styles.ts";
import "../styles/sidebar-rail.css";
import "../styles/sidebar-agent-roster.css";
import { TeamSessionSlots } from "./sidebar-agent-roster.tsx";
import { Icon } from "./solid/icon.tsx";
import { SessionOwnerChip } from "./solid/session-owner-chip.tsx";
import {
  SessionGlyph,
  renderSessionLeadingState,
  renderSessionUnreadBadge,
} from "./solid/session-presentation.tsx";
import SessionSourceArtwork, { retryFailedMasks } from "./solid/session-source-icon.tsx";

const hasBrowserLayout = !navigator.userAgent.toLowerCase().includes("jsdom");

afterEach(() => {
  document.body.replaceChildren();
});

describe.skipIf(!hasBrowserLayout)("sidebar glyph geometry", () => {
  it("keeps attention artwork compact in Team slots", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const row = {
      ...projectSidebarSession({ key: "agent:main:attention-geometry" }),
      attention: {
        kind: "error" as const,
        reason: "Synthetic failure",
        sourceSessionKey: "agent:main:attention-geometry",
      },
    };
    mountSolid(
      () => (
        <>
          {renderSessionLeadingState({ session: row, attribution: "owned" }).leadingIndicator}
          <TeamSessionSlots rows={[row]} includeChildren={false} childCount={0} />
        </>
      ),
      { container: host },
    );
    flush();
    const regular = host.querySelector(".session-glyph .sidebar-session-attention__icon > *")!;
    const compact = host.querySelector(
      ".sidebar-session-team-state .sidebar-session-attention__icon > *",
    )!;
    expect(regular.getBoundingClientRect().width).toBe(15);
    expect(compact.getBoundingClientRect().width).toBeGreaterThan(0);
    expect(compact.getBoundingClientRect().width).toBeLessThan(
      regular.getBoundingClientRect().width,
    );
  });

  it("preserves named glyph sizes in rows and the collapsed rail", () => {
    const host = document.body.appendChild(document.createElement("div"));
    mountSolid(
      () =>
        renderSessionLeadingState({
          session: projectSidebarSession({ key: "agent:main:geometry", icon: "kanban" }),
          attribution: "owned",
        }).leadingIndicator,
      { container: host },
    );
    flush();
    const artwork = host.querySelector(".session-glyph__icon > *");
    expect(artwork).not.toBeNull();
    for (const rail of [false, true]) {
      host.className = rail ? "sidebar-rail" : "";
      const { width, height } = artwork!.getBoundingClientRect();
      expect([width, height]).toEqual(rail ? [19, 19] : [16, 16]);
    }
  });

  it.each(["page", "owner"] as const)(
    "keeps %s artwork and row geometry stable when activity starts or queues",
    async (kind) => {
      const host = document.createElement("div");
      document.body.append(host);
      const query = (selector: string) => expectDefined(host.querySelector(selector), selector);
      let view: ReturnType<typeof mountSolid> | undefined;
      async function show(running: boolean, queued = false) {
        view?.unmount();
        view = mountSolid(
          () => (
            <a
              style={{
                display: "flex",
                "align-items": "center",
                gap: "8px",
                width: "220px",
                "min-height": "30px",
              }}
            >
              <SessionGlyph
                content={
                  kind === "page" ? (
                    <span class="session-glyph__icon">
                      <Icon name="clock" />
                    </span>
                  ) : (
                    <SessionOwnerChip owner={{ type: "human", id: "ada", label: "Ada" }} />
                  )
                }
                running={running}
                queued={queued}
                circular={kind !== "page"}
                badge={kind === "page" ? renderSessionUnreadBadge() : undefined}
              />
              <span data-title>Session title</span>
            </a>
          ),
          { container: host },
        );
        flush();
        const artwork = query(".session-glyph__content");
        await Promise.all(
          artwork
            .getAnimations()
            .filter((animation) => animation instanceof CSSTransition)
            .map((animation) => animation.finished),
        );
      }
      const artworkSelector = kind === "page" ? ".session-glyph__icon svg" : ".session-owner-chip";
      const bounds = (selector: string) => query(selector).getBoundingClientRect();
      await show(false);
      const idleArtwork = bounds(artworkSelector);
      const idleTitle = bounds("[data-title]");
      const idleRow = bounds("a");
      expect(idleArtwork.width).toBe(kind === "page" ? 16 : 20);
      expect(idleArtwork.height).toBe(kind === "page" ? 16 : 20);
      for (const queued of [false, true]) {
        await show(true, queued);
        const artwork = bounds(artworkSelector);
        expect([artwork.width, artwork.height]).toEqual([idleArtwork.width, idleArtwork.height]);
        expect(bounds("[data-title]").x).toBe(idleTitle.x);
        expect(bounds("a").height).toBe(idleRow.height);
        const ringElement = query(".session-glyph__ring");
        for (const animation of ringElement.getAnimations()) {
          animation.pause();
          animation.currentTime = 200;
        }
        const ring = bounds(".session-glyph__ring");
        const slot = bounds(".session-glyph");
        const ringStyle = getComputedStyle(ringElement);
        expect(ringStyle.width).toBe(ringStyle.height);
        expect(Number.parseFloat(ringStyle.width)).toBeGreaterThan(artwork.width);
        expect(ring.x + ring.width / 2).toBeCloseTo(slot.x + slot.width / 2, 3);
        expect(ring.y + ring.height / 2).toBeCloseTo(slot.y + slot.height / 2, 3);
        if (kind === "page") {
          expect(bounds(".session-glyph__badge").width).toBeGreaterThan(0);
          expect(bounds(".session-glyph__badge").width).toBeLessThan(slot.width);
        }
      }
    },
  );

  it("keeps the paired trace on its track in right-to-left layouts", () => {
    const { container } = mountSolid(() => (
      <SessionGlyph content={undefined} running ring="pair" />
    ));
    const trace = container.querySelector(".session-glyph__trace")!;
    const arcs = () => {
      const origin = trace.getBoundingClientRect();
      for (const arc of trace.getAnimations({ subtree: true })) {
        arc.pause();
        arc.currentTime = 0;
      }
      return [...trace.querySelectorAll(".session-glyph__trace-run > svg")].map((arc) => {
        const { x, y } = arc.getBoundingClientRect();
        return [x - origin.x, y - origin.y];
      });
    };
    const leftToRight = arcs();
    expect(leftToRight).toHaveLength(4);
    container.dir = "rtl";
    arcs().forEach(([x, y], index) => {
      expect(x).toBeCloseTo(leftToRight[index]![0]!, 3);
      expect(y).toBeCloseTo(leftToRight[index]![1]!, 3);
    });
  });

  it("stills the paired trace while queued", () => {
    const { container } = mountSolid(() => (
      <SessionGlyph content={undefined} running queued ring="pair" />
    ));
    const trace = container.querySelector(".session-glyph__trace")!;
    expect(trace.querySelector(".session-glyph__trace-run")).not.toBeNull();
    expect(trace.getAnimations({ subtree: true })).toEqual([]);
  });
});

describe("external sidebar artwork lifetime", () => {
  function mountMark(path: string) {
    const view = mountSolid(() => <SessionSourceArtwork channelMark={path} fallback="S" />);
    flush();
    return {
      remove: view.unmount,
      text: () => view.container.textContent,
      mask: () => view.container.querySelector<HTMLElement>(".session-css-icon")?.style.maskImage,
    };
  }
  function asset() {
    return new Response(
      '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><circle cx="4" cy="4" r="4"/></svg>',
      { headers: { "Content-Type": "image/svg+xml" } },
    );
  }
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it("keeps shared masks live across staggered teardown and evicts only idle URLs", async () => {
    const first = createDeferred<Response>();
    const fetches = vi
      .spyOn(window, "fetch")
      .mockImplementation(async () => asset())
      .mockReturnValueOnce(first.promise);
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const a = mountMark("/shared.svg");
    const b = mountMark(new URL("/shared.svg", location.href).href);
    expect(a.text()).toBe("S");
    expect(fetches).toHaveBeenCalledTimes(1);
    a.remove();
    await Promise.resolve();
    expect(fetches.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    first.resolve(asset());
    await waitForSolid(() => expect(b.mask()).toContain("blob:"));
    const ready = b.mask();
    const other = mountMark("/other.svg");
    await waitForSolid(() => expect(other.mask()).toContain("blob:"));
    expect(other.mask()).not.toBe(ready);
    const idle = other.mask();
    other.remove();
    for (let i = 0; i < 17; i++) {
      const temp = mountMark(`/mark-${i}.svg`);
      await waitForSolid(() => expect(temp.mask()).toContain("blob:"));
      temp.remove();
    }
    const revoked = revoke.mock.calls.map(([url]) => url);
    expect(revoked.filter((url) => idle?.includes(url))).toHaveLength(1);
    expect(revoked.some((url) => ready?.includes(url))).toBe(false);
    b.remove();
    const remount = mountMark("/shared.svg");
    expect(remount.mask()).toBe(ready);
    expect(fetches).toHaveBeenCalledTimes(19);
    remount.remove();
  });
  it("discards a late decode without revoking its replacement", async () => {
    const gate = createDeferred();
    vi.spyOn(window, "fetch").mockImplementation(async () => asset());
    const decode = vi.spyOn(HTMLImageElement.prototype, "decode").mockReturnValueOnce(gate.promise);
    const create = vi.spyOn(URL, "createObjectURL");
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const first = mountMark("/late.svg");
    await waitForSolid(() => expect(decode).toHaveBeenCalledOnce());
    const stale = String(create.mock.results[0]?.value);
    first.remove();
    await Promise.resolve();
    expect(revoke).toHaveBeenCalledWith(stale);
    const second = mountMark("/late.svg");
    await waitForSolid(() => expect(second.mask()).toContain("blob:"));
    const current = second.mask();
    gate.resolve();
    await gate.promise;
    flush();
    expect(second.mask()).toBe(current);
    expect(current).not.toContain(stale);
    expect(revoke.mock.calls.filter(([url]) => url === stale)).toHaveLength(1);
    expect(revoke.mock.calls.some(([url]) => current?.includes(url))).toBe(false);
    second.remove();
  });
  it("holds the fallback across remounts after decode failure until explicit retry", async () => {
    const fetches = vi.spyOn(window, "fetch").mockImplementation(async () => asset());
    vi.spyOn(HTMLImageElement.prototype, "decode").mockRejectedValueOnce(new Error("invalid SVG"));
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const broken = mountMark("/retry.svg");
    await waitForSolid(() => expect(revoke).toHaveBeenCalledOnce());
    expect(broken.text()).toBe("S");
    expect(fetches.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    broken.remove();
    expect(fetches.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    const held = mountMark("/retry.svg");
    expect(held.text()).toBe("S");
    expect(fetches).toHaveBeenCalledTimes(1);
    held.remove();
    retryFailedMasks();
    const fresh = mountMark("/retry.svg");
    await waitForSolid(() => expect(fresh.mask()).toContain("blob:"));
    expect(fetches).toHaveBeenCalledTimes(2);
    fresh.remove();
  });
  it("protects the oldest ready mask during a keyed replacement at capacity", async () => {
    const fetches = vi.spyOn(window, "fetch").mockImplementation(async () => asset());
    const create = vi.spyOn(URL, "createObjectURL");
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const path = (index: number) => `/capacity-${index}.svg`;
    for (let i = 0; i < 16; i++) {
      const idle = mountMark(path(i));
      await waitForSolid(() => expect(idle.mask()).toContain("blob:"));
      idle.remove();
      await Promise.resolve();
    }
    const oldest = String(create.mock.results[0]?.value);
    const [mark, setMark] = createSignal(path(16));
    const view = mountSolid(() => <SessionSourceArtwork channelMark={mark()} fallback="S" />);
    const cue = () => ({
      mask: view.container.querySelector<HTMLElement>(".session-css-icon")?.style.maskImage,
      text: view.container.textContent,
    });
    await waitForSolid(() => expect(cue().mask).toContain("blob:"));
    expect(fetches).toHaveBeenCalledTimes(17);
    expect(revoke).not.toHaveBeenCalledWith(oldest);
    const held = createDeferred<Response>();
    fetches.mockReturnValueOnce(held.promise);
    setMark(path(0));
    flush();
    const immediate = cue();
    await Promise.resolve();
    flush();
    const pending = cue();
    const probe = new Image();
    probe.src = oldest;
    const live = await probe.decode().then(
      () => probe.naturalWidth > 0,
      () => false,
    );
    held.resolve(new Response(null, { status: 503 }));
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
    flush();
    const ready = { mask: expect.stringContaining(oldest), text: "" };
    expect({
      immediate,
      pending,
      settled: cue(),
      live,
      fetches: fetches.mock.calls.length,
      allocations: create.mock.calls.length,
      revoked: revoke.mock.calls.some(([url]) => url === oldest),
    }).toEqual({
      immediate: ready,
      pending: ready,
      settled: ready,
      live: true,
      fetches: 17,
      allocations: 17,
      revoked: false,
    });
    view.unmount();
    await Promise.resolve();
    const allocated = new Set(create.mock.results.map((result) => result.value));
    expect(revoke.mock.calls.filter(([url]) => allocated.has(url))).toHaveLength(1);
  });
});

import { listen } from "../../../lib/reactive/listener.ts";

function findChild(parent: Element, predicate: (child: Element) => boolean): Element | null {
  for (let child = parent.firstElementChild; child; child = child.nextElementSibling) {
    if (predicate(child)) {
      return child;
    }
  }
  return null;
}

function findDescendant(root: Element, predicate: (node: Element) => boolean): Element | null {
  const stack: Element[] = [];
  for (let child = root.lastElementChild; child; child = child.previousElementSibling) {
    stack.push(child);
  }
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (predicate(current)) {
      return current;
    }
    for (let child = current.lastElementChild; child; child = child.previousElementSibling) {
      stack.push(child);
    }
  }
  return null;
}

function walkDescendants(root: Element, visit: (node: Element) => void): void {
  const stack: Element[] = [];
  for (let child = root.lastElementChild; child; child = child.previousElementSibling) {
    stack.push(child);
  }
  while (stack.length > 0) {
    const current = stack.pop()!;
    visit(current);
    for (let child = current.lastElementChild; child; child = child.previousElementSibling) {
      stack.push(child);
    }
  }
}

function findActivityBody(group: Element): HTMLElement | null {
  const body = findChild(
    group,
    (child) =>
      child.classList.contains("chat-activity-group__body") &&
      !child.hasAttribute("data-collapse-ghost"),
  );
  return body instanceof HTMLElement ? body : null;
}

function onAnimationEnd(animation: Animation | undefined, handler: () => void): void {
  if (!(animation instanceof EventTarget)) {
    return;
  }
  listen(animation, "finish", handler, { once: true });
  listen(animation, "cancel", handler, { once: true });
}

export function observeTurnMotion(thread: HTMLElement) {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const fades = new Map<StaticRange, { start: number; layer: Highlight }>();
  let frame = 0;
  const shade = (step: number) => {
    const name = "chat-word-" + step;
    let layer = CSS.highlights.get(name);
    if (!layer) {
      layer = new Highlight();
      CSS.highlights.set(name, layer);
    }
    return layer;
  };
  const paint = (time: number) => {
    for (const [range, fade] of fades) {
      const step = Math.max(0, Math.floor(((time - fade.start) * 9) / 220));
      if (step >= 9 || reduced.matches || !range.startContainer.isConnected) {
        fade.layer.delete(range);
        fades.delete(range);
        continue;
      }
      const layer = shade(step);
      if (layer !== fade.layer) {
        fade.layer.delete(range);
        layer.add(range);
        fade.layer = layer;
      }
    }
    frame = fades.size ? requestAnimationFrame(paint) : 0;
  };
  const changing = new WeakMap<Element, Animation>();
  const savedStarts = new Map<string, { start: number; active?: Animation }>();
  const recentTexts = new Map<string, { ts: number; progressId: string | null }>();
  let latest:
    | { bubble: Element; prose: Element; text: string; start: number; animation?: Animation }
    | undefined;
  const seen = new WeakSet<Element>();
  let overlap: { live: Element; saved: Element } | undefined;
  const clearOverlap = () => {
    overlap?.live.removeAttribute("data-preview-superseded");
    overlap = undefined;
  };
  const isThreadConcealed = () => {
    if (thread.hasAttribute("data-restoring")) {
      return true;
    }
    const pane = thread.closest(".chat-pane-cache__pane");
    if (!pane) {
      return false;
    }
    if (!pane.classList.contains("chat-pane-cache__pane--visible")) {
      return true;
    }
    if (pane.hasAttribute("data-switch-incoming")) {
      return true;
    }
    const cache = pane.parentElement;
    if (
      cache?.classList.contains("chat-pane-cache") &&
      !pane.hasAttribute("data-switch-outgoing") &&
      findChild(
        cache,
        (child) =>
          child.classList.contains("chat-pane-cache__pane") &&
          child.hasAttribute("data-switch-outgoing"),
      )
    ) {
      return true;
    }
    return false;
  };
  const enter = (bubble: Element, suppressAnimation = false) => {
    const body = bubble.parentElement;
    if (
      !body?.classList.contains("chat-agent-run-body") ||
      seen.has(bubble) ||
      !bubble.closest("[data-chat-streaming]") ||
      !bubble.isConnected
    ) {
      return;
    }
    const prose = findDescendant(bubble, (node) => node.classList.contains("chat-text"));
    if (!prose?.textContent) {
      return;
    }
    seen.add(bubble);
    if (suppressAnimation || isThreadConcealed()) {
      return;
    }
    const live = bubble.classList.contains("streaming");
    const progressId = bubble.getAttribute("data-progress-id");
    const id = progressId ?? bubble.getAttribute("data-message-id");
    const now = performance.now();
    const stream = latest;
    const saved = !live && id ? savedStarts.get(id) : undefined;
    let start = saved?.start ?? now;
    const matchesStream =
      stream &&
      (!live || !stream.bubble.isConnected) &&
      (stream.text === prose.textContent || stream.prose.textContent === prose.textContent);
    if (matchesStream) {
      start = stream.start;
      latest = undefined;
      if (!live && stream.bubble.parentElement === body) {
        clearOverlap();
        overlap = { live: stream.bubble, saved: bubble };
        stream.bubble.setAttribute("data-preview-superseded", "");
      }
    }
    if (!live && stream && !stream.bubble.isConnected && prose.childElementCount > 1) {
      latest = undefined;
      return;
    }
    const textKey = prose.textContent;
    if (!live && !matchesStream && !saved) {
      const prior = recentTexts.get(textKey);
      if (
        prior !== undefined &&
        now - prior.ts < 1500 &&
        !prior.progressId &&
        Boolean(progressId)
      ) {
        return;
      }
    }
    recentTexts.set(textKey, { ts: now, progressId });
    if (recentTexts.size > 32) {
      for (const [k, entry] of recentTexts) {
        if (now - entry.ts >= 1500) {
          recentTexts.delete(k);
        }
      }
    }
    const target = live ? (prose.firstElementChild ?? prose) : prose;
    if (live) {
      prose.setAttribute("data-preview-enter", "");
    }
    let animation = matchesStream ? stream.animation : saved?.active;
    if (
      animation &&
      animation.effect instanceof KeyframeEffect &&
      animation.playState !== "finished"
    ) {
      animation.effect.target = target;
    } else if (now - start < 210 && typeof target.animate === "function") {
      const maskImage = "linear-gradient(black calc(100% - 1lh), transparent)";
      const frames = progressId
        ? [
            { opacity: 0, maskImage, maskSize: "100% 100%" },
            { opacity: 1, maskImage, maskSize: "100% calc(100% + 1lh)" },
          ]
        : [{ opacity: 0 }, { opacity: 1 }];
      animation = target.animate(frames, {
        duration: 210,
        delay: start - now,
        easing: "ease-out",
      });
    }
    if (live) {
      latest = { bubble, prose, text: prose.textContent, start, animation };
    } else if (id && !saved) {
      const entry = { start, active: animation };
      savedStarts.set(id, entry);
      if (animation) {
        const clear = () => {
          entry.active = undefined;
        };
        onAnimationEnd(animation, clear);
      }
    }
  };
  const observer = new MutationObserver((records) => {
    if (
      overlap &&
      (!overlap.live.isConnected ||
        !overlap.saved.isConnected ||
        findDescendant(overlap.live, (node) => node.classList.contains("chat-text"))
          ?.textContent !==
          findDescendant(overlap.saved, (node) => node.classList.contains("chat-text"))
            ?.textContent)
    ) {
      clearOverlap();
    }
    if (reduced.matches || !thread.hasAttribute("data-preview-live")) {
      latest = undefined;
      savedStarts.clear();
      recentTexts.clear();
      return;
    }
    const changed = new Set<Element>();
    for (const { target, oldValue, addedNodes, type } of records) {
      const element = target instanceof Element ? target : target.parentElement;
      if (type === "childList") {
        for (const node of addedNodes) {
          if (!(node instanceof Element) || node.hasAttribute("data-collapse-ghost")) {
            continue;
          }
          if (node.classList.contains("chat-bubble")) {
            enter(node);
          } else if (
            node.matches(
              ".chat-agent-run-body, .chat-group, .chat-virtual-row, .chat-group-messages",
            )
          ) {
            const bubbles: Element[] = [];
            walkDescendants(node, (candidate) => {
              if (
                candidate.classList.contains("chat-bubble") &&
                candidate.parentElement?.classList.contains("chat-agent-run-body")
              ) {
                bubbles.push(candidate);
              }
            });
            const bulkSavedHydration =
              bubbles.filter((b) => !b.classList.contains("streaming")).length >= 2;
            for (const bubble of bubbles) {
              enter(bubble, bulkSavedHydration && !bubble.classList.contains("streaming"));
            }
          } else if (node.classList.contains("chat-text")) {
            const bubble = node.closest(".chat-bubble");
            if (bubble) {
              enter(bubble);
            }
          }
        }
        if (element?.classList.contains("chat-text")) {
          const bubble = element.closest(".chat-bubble");
          if (bubble) {
            enter(bubble);
          }
        }
      }
      const status = element?.matches(
        ".chat-working-indicator__status > span:first-child:not(.sr-only)",
      );
      if (
        type === "characterData" &&
        element?.classList.contains("chat-activity-group__label") &&
        element.closest(".chat-activity-group__summary")
      ) {
        continue;
      }
      if (
        status ||
        element?.classList.contains("chat-activity-group__label") ||
        element?.classList.contains("chat-tool-disclosure__content")
      ) {
        if (
          element?.isConnected &&
          !element.closest("[hidden]") &&
          oldValue !== element.textContent
        ) {
          changed.add(element.closest(".chat-activity-group__summary") ?? element);
        }
        continue;
      }
      if (!(target instanceof Text) || !oldValue) {
        continue;
      }
      if (latest?.prose.contains(target)) {
        latest.text = latest.prose.textContent;
      }
      if (
        typeof Highlight === "undefined" ||
        typeof StaticRange === "undefined" ||
        target.length <= oldValue.length ||
        !target.data.startsWith(oldValue) ||
        !target.parentElement?.closest(
          ".chat-bubble.streaming :is(.chat-text, .chat-thinking) :is(p, li, h1, h2, h3, h4, h5, h6)",
        ) ||
        target.parentElement.closest("code, pre, table")
      ) {
        continue;
      }
      const start = performance.now();
      const first = oldValue.length + target.data.slice(oldValue.length).search(/\S/u);
      if (first < oldValue.length) {
        continue;
      }
      const range = new StaticRange({
        startContainer: target,
        startOffset: first,
        endContainer: target,
        endOffset: target.length,
      });
      const layer = shade(0);
      layer.add(range);
      fades.set(range, { start, layer });
    }
    for (const row of changed) {
      const running = changing.get(row);
      if (running) {
        if (row.classList.contains("chat-activity-group__label")) {
          running.currentTime = 0;
        }
        continue;
      }
      if (typeof row.animate !== "function") {
        continue;
      }
      const animation = row.animate([{ opacity: 0.5 }, { opacity: 1 }], {
        duration: 130,
        easing: "ease-out",
      });
      changing.set(row, animation);
      const release = () => changing.delete(row);
      onAnimationEnd(animation, release);
    }
    if (!frame && fades.size) {
      frame = requestAnimationFrame(paint);
    }
  });
  observer.observe(thread, {
    subtree: true,
    childList: true,
    characterData: true,
    characterDataOldValue: true,
  });
  let disclosure: MutationObserver | undefined;
  const activeDisclosures = new Set<() => void>();
  const groupDisclosures = new WeakMap<Element, () => void>();
  const cloneCollapseGhost = (group: Element): HTMLElement | null => {
    if (!group.classList.contains("chat-activity-group")) {
      return null;
    }
    const body = findActivityBody(group);
    if (!body || body.hasAttribute("hidden") || body.childElementCount === 0) {
      return null;
    }
    const ghost = body.cloneNode(true) as HTMLElement;
    ghost.removeAttribute("id");
    walkDescendants(ghost, (identified) => {
      if (identified.hasAttribute("id")) {
        identified.removeAttribute("id");
      }
    });
    ghost.removeAttribute("hidden");
    ghost.setAttribute("data-collapse-ghost", "");
    ghost.setAttribute("aria-hidden", "true");
    ghost.inert = true;
    ghost.style.pointerEvents = "none";
    return ghost;
  };
  const toggle = (event: Event) => {
    if (reduced.matches || !(event.target instanceof Element)) {
      return;
    }
    const button = event.target.closest(".chat-activity-group__summary, .chat-reasoning > button");
    const group = button?.parentElement;
    if (!group || !button || group.classList.contains("chat-work-group")) {
      return;
    }
    const from = group.getBoundingClientRect().height;
    const collapseGhost =
      button.getAttribute("aria-expanded") === "true" ? cloneCollapseGhost(group) : null;
    disclosure?.disconnect();
    disclosure = new MutationObserver(() => {
      disclosure?.disconnect();
      if (!group.isConnected || reduced.matches) {
        return;
      }
      groupDisclosures.get(group)?.();
      const to = group.getBoundingClientRect().height;
      if (from === to) {
        return;
      }
      const body = findActivityBody(group);
      const mountedGhost =
        to < from && collapseGhost && body?.hasAttribute("hidden") ? collapseGhost : null;
      let ghostMotion: Animation | undefined;
      if (mountedGhost) {
        group.append(mountedGhost);
        if (typeof mountedGhost.animate === "function") {
          ghostMotion = mountedGhost.animate([{ opacity: 1 }, { opacity: 0 }], {
            duration: 140,
            easing: "ease-out",
            fill: "forwards",
          });
        }
      }
      const animation = group.animate(
        [
          { height: from + "px", overflow: "clip" },
          { height: to + "px", overflow: "clip" },
        ],
        { duration: 160, easing: "ease-out" },
      );
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) {
          return;
        }
        cleaned = true;
        activeDisclosures.delete(cleanup);
        if (groupDisclosures.get(group) === cleanup) {
          groupDisclosures.delete(group);
        }
        animation?.cancel?.();
        ghostMotion?.cancel?.();
        mountedGhost?.remove();
      };
      activeDisclosures.add(cleanup);
      groupDisclosures.set(group, cleanup);
      onAnimationEnd(animation, cleanup);
    });
    disclosure.observe(button, { attributeFilter: ["aria-expanded"] });
  };
  const stopClick = listen(thread, "click", toggle, true);
  return () => {
    clearOverlap();
    stopClick();
    disclosure?.disconnect();
    for (const cleanup of activeDisclosures) {
      cleanup();
    }
    observer.disconnect();
    cancelAnimationFrame(frame);
    for (const [range, fade] of fades) {
      fade.layer.delete(range);
    }
    fades.clear();
  };
}

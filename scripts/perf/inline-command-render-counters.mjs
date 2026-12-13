// External attribution probe. Never include its samples in timing acceptance.
// Reuses the owner-registration boundary from control-ui-cold-load-probes.ts.
export function installInlineCommandRenderCounters() {
  const owners = new Map();
  const runOwners = new Map();
  const NativeWeakMap = window.WeakMap;
  class RegistrationWeakMap extends NativeWeakMap {
    set(host, owner) {
      super.set(host, owner);
      if (
        owner?.values &&
        owner.fields?.includes("chatToolMessages") &&
        typeof owner.notify === "function" &&
        host?.toolStreamById instanceof Map
      ) {
        runOwners.set(host, owner);
      }
      if (
        host instanceof HTMLElement &&
        host.localName === "openclaw-chat-pane" &&
        owner?.element === host &&
        typeof owner.render === "function"
      ) {
        owners.set(host, owner);
      }
      return this;
    }
  }
  window.WeakMap = RegistrationWeakMap;
  let active = false;
  let observer;
  let priorHook;
  let outputOnly;
  let recovery;
  let stopRecovery;
  let recoveryObserver;
  let recoveryFrame;
  const originals = new Map();
  const runOriginals = new Map();
  const counts = {
    runPublications: 0,
    runAnimationFramesScheduled: 0,
    paneRenderCalls: 0,
    paneInvalidations: 0,
    paneCommits: 0,
    paneDomMutationRecords: 0,
    composerDomMutationRecords: 0,
    commandRowDomMutationRecords: 0,
    previewDomMutationRecords: 0,
  };
  const rows = new Map();
  const markerVisible = (output, marker) => {
    if (
      !output.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ||
      output.closest("[inert]")
    ) {
      return false;
    }
    const text = output.textContent ?? "";
    const viewport = window.visualViewport;
    const clips = [
      {
        left: viewport?.offsetLeft ?? 0,
        top: viewport?.offsetTop ?? 0,
        right: (viewport?.offsetLeft ?? 0) + (viewport?.width ?? innerWidth),
        bottom: (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight),
      },
    ];
    for (let parent = output; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.clip !== "auto" || style.clipPath !== "none") {
        return false;
      }
      if (parent === document.documentElement || parent === document.scrollingElement) {
        continue;
      }
      const paint = /(?:^|\s)(?:paint|strict|content)(?:\s|$)/u.test(style.contain);
      if (!paint && style.overflowX === "visible" && style.overflowY === "visible") {
        continue;
      }
      const bounds = parent.getBoundingClientRect();
      clips.push({
        left: paint || style.overflowX !== "visible" ? bounds.left + parent.clientLeft : -Infinity,
        right:
          paint || style.overflowX !== "visible"
            ? bounds.left + parent.clientLeft + parent.clientWidth
            : Infinity,
        top: paint || style.overflowY !== "visible" ? bounds.top + parent.clientTop : -Infinity,
        bottom:
          paint || style.overflowY !== "visible"
            ? bounds.top + parent.clientTop + parent.clientHeight
            : Infinity,
      });
    }
    for (
      let index = text.indexOf(marker);
      index >= 0;
      index = text.indexOf(marker, index + marker.length)
    ) {
      const walker = document.createTreeWalker(output, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      let offset = 0;
      let started = false;
      let ended = false;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const length = node.textContent?.length ?? 0;
        if (!started && index >= offset && index < offset + length) {
          range.setStart(node, index - offset);
          started = true;
        }
        if (started && index + marker.length <= offset + length) {
          range.setEnd(node, index + marker.length - offset);
          ended = true;
          break;
        }
        offset += length;
      }
      if (!ended) {
        continue;
      }
      const rects = [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0);
      if (
        rects.length &&
        rects.every((rect) =>
          clips.every(
            (clip) =>
              rect.left >= clip.left - 0.5 &&
              rect.right <= clip.right + 0.5 &&
              rect.top >= clip.top - 0.5 &&
              rect.bottom <= clip.bottom + 0.5,
          ),
        )
      ) {
        return true;
      }
    }
    return false;
  };
  const record = (records) => {
    for (const mutation of records) {
      counts.paneDomMutationRecords++;
      const element =
        mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
      if (element?.closest(".agent-chat__composer-shell")) {
        counts.composerDomMutationRecords++;
      }
      const row = element?.closest(".chat-tool-row");
      if (row) {
        counts.commandRowDomMutationRecords++;
        rows.set(row, (rows.get(row) ?? 0) + 1);
      }
      if (element?.closest(".chat-command-trail__preview")) {
        counts.previewDomMutationRecords++;
      }
    }
  };
  const hook = (host, phase) => {
    if (active && [...owners].some(([element, owner]) => host === element || host === owner)) {
      if (phase === "invalidate") {
        counts.paneInvalidations++;
      }
      if (phase === "commit") {
        counts.paneCommits++;
      }
    }
    if (typeof priorHook?.value === "function") {
      priorHook.value(host, phase);
    }
  };
  window.inlineCommandRenderCounters = {
    isSettled(sessionKey) {
      return (
        [...owners.values()].find((pane) => pane.state?.sessionKey === sessionKey)?.transcript
          .isPositionSettled === true
      );
    },
    async afterCommit(sessionKey) {
      const owner = [...owners.values()].find((pane) => pane.state?.sessionKey === sessionKey);
      if (!owner) {
        throw new Error("Expected captured transcript owner");
      }
      await owner.awaitDomCommit();
    },
    beginRecovery(sessionKey, marker) {
      stopRecovery?.();
      recoveryObserver?.disconnect();
      cancelAnimationFrame(recoveryFrame);
      const owner = [...owners.values()].find((pane) => pane.state?.sessionKey === sessionKey);
      if (!owner || !owner.transcript.isPositionSettled) {
        throw new Error("Expected a settled retained transcript before recovery");
      }
      if (!/^inline-recovery-(?:cold|warm)-[a-f0-9]{32}:$/u.test(marker)) {
        throw new Error("Expected a phase-specific recovery marker");
      }
      recovery = {
        marker,
        startAt: performance.now(),
        published: true,
        changes: [],
        repeatedTrue: 0,
        repeatedFalse: 0,
        releasedAt: null,
        visibleAt: null,
        readyAt: null,
        response: null,
      };
      stopRecovery = owner.transcript.subscribe(() => {
        const settled = owner.transcript.isPositionSettled;
        if (settled === recovery.published) {
          recovery[settled ? "repeatedTrue" : "repeatedFalse"]++;
        } else {
          recovery.changes.push({ at: performance.now(), settled });
          recovery.published = settled;
        }
      });
      recovery.readActual = () => owner.transcript.isPositionSettled;
      recovery.readRendered = () =>
        [...owner.element.querySelectorAll("openclaw-chat-tool-card")].some(
          (card) =>
            card.querySelector(".chat-tool-row--running") &&
            [
              ...card.querySelectorAll(
                ".chat-tool-term__out code, .chat-command-trail__preview pre",
              ),
            ].some((output) => output.textContent.includes(marker)),
        );
      recovery.readVisible = () =>
        [...owner.element.querySelectorAll("openclaw-chat-tool-card")].some(
          (card) =>
            card.querySelector('.chat-tool-row--running[aria-expanded="true"]') &&
            [...card.querySelectorAll(".chat-tool-term__out code")].some((output) =>
              markerVisible(output, marker),
            ),
        );
      recovery.element = owner.element;
    },
    releaseRecovery(response, release) {
      if (
        !recovery ||
        response?.method !== "chat.history" ||
        response.ok !== true ||
        response.hasFinalMarker !== true ||
        response.marker !== recovery.marker ||
        typeof release !== "function"
      ) {
        throw new Error("Expected a successful held history response with final stdout");
      }
      recovery.response = {
        marker: response.marker,
        method: response.method,
        ok: true,
        hasFinalMarker: true,
        receivedAt: response.receivedAt,
      };
      recovery.actualBeforeRelease = recovery.readActual();
      recovery.publishedBeforeRelease = recovery.published;
      if (recovery.actualBeforeRelease !== false || recovery.publishedBeforeRelease !== false) {
        throw new Error("Recovery release requires current and published readiness to be false");
      }
      recovery.renderedBeforeRelease = recovery.readRendered();
      recovery.visibleBeforeRelease = recovery.renderedBeforeRelease && recovery.readVisible();
      if (recovery.renderedBeforeRelease) {
        throw new Error("Already-rendered stdout cannot qualify as recovery latency");
      }
      const sample = () => {
        if (!recovery || recovery.releasedAt === null) {
          return;
        }
        const at = performance.now();
        if (recovery.readyAt === null && recovery.readActual()) {
          recovery.readyAt = at;
        }
        if (recovery.visibleAt === null && recovery.readVisible()) {
          recovery.visibleAt = performance.now();
        }
      };
      const frame = () => {
        sample();
        if (recovery && (recovery.readyAt === null || recovery.visibleAt === null)) {
          recoveryFrame = requestAnimationFrame(frame);
        }
      };
      recoveryObserver = new MutationObserver(sample);
      recoveryObserver.observe(recovery.element, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
      });
      recovery.releasedAt = performance.now();
      release();
      queueMicrotask(sample);
      recoveryFrame = requestAnimationFrame(frame);
      return recovery.releasedAt;
    },
    recovery() {
      if (!recovery) {
        return null;
      }
      const { readActual, readRendered, readVisible, element, ...receipt } = recovery;
      void readRendered;
      void readVisible;
      void element;
      return { ...receipt, actual: readActual() };
    },
    finishRecovery() {
      const receipt = this.recovery();
      stopRecovery?.();
      recoveryObserver?.disconnect();
      cancelAnimationFrame(recoveryFrame);
      recoveryObserver = undefined;
      recoveryFrame = undefined;
      stopRecovery = undefined;
      recovery = undefined;
      return receipt && { ...receipt, endAt: performance.now() };
    },
    start() {
      if (active || owners.size === 0) {
        throw new Error("Expected captured pane owner before counters start");
      }
      for (const key of Object.keys(counts)) {
        counts[key] = 0;
      }
      rows.clear();
      originals.clear();
      runOriginals.clear();
      outputOnly = undefined;
      // Existing registration maps must stop capturing before the measured work.
      window.WeakMap = NativeWeakMap;
      Object.defineProperty(
        RegistrationWeakMap.prototype,
        "set",
        Object.getOwnPropertyDescriptor(NativeWeakMap.prototype, "set"),
      );
      priorHook = Object.getOwnPropertyDescriptor(window, "openclawRenderLifecycleTestHook");
      const priorCallback = window.openclawRenderLifecycleTestHook;
      priorHook = { descriptor: priorHook, value: priorCallback };
      Object.defineProperty(window, "openclawRenderLifecycleTestHook", {
        configurable: true,
        value: hook,
      });
      for (const [host, owner] of owners) {
        const render = owner.render;
        originals.set(owner, render);
        owner.render = function (...args) {
          if (active && host.isConnected) {
            counts.paneRenderCalls++;
          }
          return render.apply(this, args);
        };
      }
      for (const [state, owner] of runOwners) {
        if (![...owners.values()].some((pane) => pane.state === state)) {
          continue;
        }
        const { notify, publish } = owner;
        runOriginals.set(owner, { notify, publish });
        owner.notify = function (...args) {
          if (active) {
            counts.runPublications++;
          }
          return notify.apply(this, args);
        };
        owner.publish = function (...args) {
          const previousFrame = this.frame;
          const result = publish.apply(this, args);
          if (active && this.frame !== null && this.frame !== previousFrame) {
            counts.runAnimationFramesScheduled++;
          }
          return result;
        };
      }
      if (runOriginals.size !== owners.size) {
        throw new Error("Expected one captured run owner per pane before counters start");
      }
      observer = new MutationObserver(record);
      for (const host of owners.keys()) {
        observer.observe(host, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
        });
      }
      active = true;
    },
    beginOutputOnly() {
      record(observer.takeRecords());
      outputOnly = { startAt: performance.now(), before: { ...counts } };
    },
    finish() {
      record(observer.takeRecords());
      observer.disconnect();
      active = false;
      for (const [owner, render] of originals) {
        owner.render = render;
      }
      for (const [owner, methods] of runOriginals) {
        owner.notify = methods.notify;
        owner.publish = methods.publish;
      }
      if (priorHook.descriptor) {
        Object.defineProperty(window, "openclawRenderLifecycleTestHook", priorHook.descriptor);
      } else {
        delete window.openclawRenderLifecycleTestHook;
      }
      return {
        counts,
        rows: [...rows.values()],
        paneOwners: owners.size,
        runOwners: runOriginals.size,
        outputOnly: outputOnly
          ? {
              startAt: outputOnly.startAt,
              endAt: performance.now(),
              counts: Object.fromEntries(
                Object.entries(counts).map(([key, value]) => [key, value - outputOnly.before[key]]),
              ),
            }
          : null,
        interpretation:
          "Pane render calls and explicit lifecycle notifications; row/preview DOM mutation records are not Solid render or binding counts. No snapshot-computation count is available at this boundary.",
        overhead:
          "Traffic-dependent wrappers and MutationObserver callbacks. Attribution only; exclude from CPU, latency, memory acceptance.",
      };
    },
  };
}

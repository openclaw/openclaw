const EXIT_DURATION_MS = 240;
const EXIT_EASING = "cubic-bezier(0.2, 0, 0, 1)";
const SNAPSHOT_ATTRIBUTES = [
  "id",
  "data-session-key",
  "data-session-tree",
  "data-session-window-key",
];

export function startSidebarArchiveExit(row: HTMLElement) {
  const tree = row.closest<HTMLElement>(".sidebar-session-tree") ?? row;
  const list = tree.parentElement;
  const view = row.ownerDocument.defaultView;
  if (
    !list ||
    !view ||
    typeof tree.animate !== "function" ||
    view.matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    return undefined;
  }
  const bounds = tree.getBoundingClientRect();
  const viewport = tree.closest(".sidebar-shell__body")?.getBoundingClientRect();
  if (viewport && (bounds.bottom <= viewport.top || bounds.top >= viewport.bottom)) {
    return undefined;
  }
  const height = bounds.height;
  let snapshot: HTMLElement | undefined;
  const observer = new MutationObserver((records) => {
    const removal = records.find((record) => [...record.removedNodes].includes(tree));
    if (removal) {
      observer.disconnect();
      snapshot = insertSnapshot(tree, height, list, removal.nextSibling);
    }
  });
  observer.observe(list, { childList: true });
  return {
    finishObserving: () => view.requestAnimationFrame(() => observer.disconnect()),
    cancel() {
      observer.disconnect();
      snapshot?.remove();
    },
  };
}

function insertSnapshot(tree: HTMLElement, height: number, list: HTMLElement, next: Node | null) {
  // SAFETY: a deep clone of an HTMLElement is an HTMLElement of the same type.
  const snapshot = tree.cloneNode(true) as HTMLElement;
  for (const element of [snapshot, ...snapshot.getElementsByTagName("*")]) {
    for (const name of SNAPSHOT_ATTRIBUTES) {
      element.removeAttribute(name);
    }
  }
  snapshot.dataset.sidebarArchiveExit = "";
  snapshot.inert = true;
  snapshot.setAttribute("aria-hidden", "true");
  snapshot.style.overflow = "hidden";
  snapshot.style.position = "relative";
  snapshot.style.top = snapshot.style.marginBlockStart;
  snapshot.style.marginBlockStart = "0";
  list.insertBefore(snapshot, next?.parentNode === list ? next : null);
  const fade = { opacity: 0, translate: "-10px 0", scale: "0.98", filter: "blur(1.5px)" };
  const shown = { opacity: 1, translate: "0 0", scale: "1", filter: "blur(0)" };
  const keyframes = [
    { ...shown, height: `${height}px` },
    { ...fade, height: `${height}px`, offset: 0.5 },
    {
      ...fade,
      height: "0px",
      marginBottom: `${-Number.parseFloat(getComputedStyle(list).rowGap) || 0}px`,
    },
  ];
  const finish = () => {
    snapshot.remove();
  };
  snapshot
    .animate(keyframes, { duration: EXIT_DURATION_MS, easing: EXIT_EASING, fill: "forwards" })
    .finished.then(finish, finish);
  return snapshot;
}

export const MIN_PAGE_WIDTH = 480;
let sidebarWidth = 0;

type RightDock = {
  minimum: number;
  preferred: number;
  limit: number;
  update: (widthChanged: boolean) => void;
};

const openDocks = new Set<RightDock>();

// Reserve every dock's minimum first. An existing dock keeps its preferred
// width if possible and gets it back when a neighboring dock closes.
function fitDocks(changed?: RightDock) {
  let available = window.innerWidth - sidebarWidth - MIN_PAGE_WIDTH;
  for (const dock of openDocks) {
    available -= dock.minimum;
  }
  for (const dock of openDocks) {
    const limit = dock.minimum + Math.max(0, available);
    available -= Math.min(dock.preferred, limit) - dock.minimum;
    if (dock.limit !== limit) {
      const previous = dock.limit;
      dock.limit = limit;
      if (dock !== changed) {
        dock.update(Math.min(previous, limit) < dock.preferred);
      }
    }
  }
}

export function setShellSidebarWidth(width: number) {
  if (width !== sidebarWidth) {
    sidebarWidth = width;
    fitDocks();
  }
}

export function reserveRightDock(dock: RightDock, visible: boolean) {
  if (visible) {
    openDocks.add(dock);
  } else if (openDocks.delete(dock)) {
    dock.limit = Infinity;
  } else {
    return;
  }
  fitDocks(dock);
}

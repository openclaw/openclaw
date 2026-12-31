import type { RouteLocation } from "@openclaw/uirouter";
import { definePage } from "@openclaw/uirouter";
import { routePageSpec } from "../../app-route-paths.ts";
import type { SolidRouteProps } from "../../app-route-types.tsx";
import { ShellLayoutBoundary } from "../../app/shell-layout-traits-solid.tsx";

export const page = definePage({
  ...routePageSpec("terminal"),
  loader: (_context: unknown, { location }: { location: RouteLocation }) => location,
  component: () =>
    import("./terminal-page.tsx").then((module) => ({
      renderSolid: (props: SolidRouteProps<RouteLocation>) => (
        <ShellLayoutBoundary traits={{ terminalPage: true }}>
          <module.TerminalPage location={props.data ?? null} />
        </ShellLayoutBoundary>
      ),
    })),
});

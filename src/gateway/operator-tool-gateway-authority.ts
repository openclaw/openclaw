import { AsyncContext } from "../shared/async-context.js";
import type { OperatorToolGatewayAuthority } from "./server-plugin-in-process-dispatch.types.js";

// Direct tool preparation and bundled plugins share the admitted request authority.
const authority = new AsyncContext<OperatorToolGatewayAuthority>(
  Symbol.for("openclaw.operatorToolGatewayAuthority"),
);

export function readOperatorToolGatewayAuthority(): OperatorToolGatewayAuthority | undefined {
  return authority.getStore();
}

export function runWithOperatorToolGatewayAuthority<T>(
  value: OperatorToolGatewayAuthority,
  run: () => T,
): T {
  return authority.run(value, run);
}

export function runOutsideOperatorToolGatewayAuthority<T>(run: () => T): T {
  return authority.exit(run);
}

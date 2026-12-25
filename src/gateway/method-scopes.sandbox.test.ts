import { describe, expect, it } from "vitest";
import { authorizeOperatorScopesForMethod } from "./method-scopes.js";

describe("sandbox gateway method scopes", () => {
  it("requires operator.admin for sandbox.recreate", () => {
    expect(authorizeOperatorScopesForMethod("sandbox.recreate", ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.admin",
    });
    expect(authorizeOperatorScopesForMethod("sandbox.recreate", ["operator.write"])).toEqual({
      allowed: false,
      missingScope: "operator.admin",
    });
    expect(
      authorizeOperatorScopesForMethod("sandbox.recreate", ["operator.sessions.write"]),
    ).toEqual({
      allowed: false,
      missingScope: "operator.admin",
    });
    expect(authorizeOperatorScopesForMethod("sandbox.recreate", ["operator.admin"])).toEqual({
      allowed: true,
    });
  });
});

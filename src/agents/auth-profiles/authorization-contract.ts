export type AuthProfileAuthorization = {
  readonly authorizationId: string;
  assertCurrent: () => void;
  revalidate: () => Promise<void>;
  dispose: () => void;
};

export class AuthProfileAuthorizationError extends Error {
  readonly code: "MCP_AUTHORIZATION_RETIRED" | "MCP_AUTHORIZATION_UNAVAILABLE";
  readonly accountGone: boolean;
  constructor(disposition: "retired" | "unavailable", options?: { accountGone?: true }) {
    super(
      disposition === "retired"
        ? "MCP authorization was disconnected or replaced"
        : "MCP authorization state is temporarily unavailable",
    );
    this.name = "McpConnectionAuthorityError";
    this.code =
      disposition === "retired" ? "MCP_AUTHORIZATION_RETIRED" : "MCP_AUTHORIZATION_UNAVAILABLE";
    this.accountGone = options?.accountGone === true;
  }
}

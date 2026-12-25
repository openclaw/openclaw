// The macOS app executable opens its GUI unless terminal variables or this one are set:
// https://tailscale.com/docs/reference/tailscale-cli
export const TAILSCALE_CLI_ENV = { TAILSCALE_BE_CLI: "1" } as const;

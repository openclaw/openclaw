#!/usr/bin/env node
// Mirrors the macOS app executable: without CLI mode it reports a GUI failure on stdout and exits 0.
const args = process.argv.slice(2);
if (process.env.TAILSCALE_BE_CLI !== "1") {
  process.stdout.write("The Tailscale GUI failed to start: (Tailscale.CLIError error 3.)\n");
} else if (args[0] === "status") {
  process.stdout.write(
    JSON.stringify({ BackendState: "Running", Self: { DNSName: "mac.tailnet.ts.net." } }),
  );
} else if (args[0] === "whois") {
  process.stdout.write(JSON.stringify({ UserProfile: { LoginName: "mac@example.com" } }));
} else if (args[1] === "status") {
  process.stdout.write(
    JSON.stringify({
      AllowFunnel: { "mac.tailnet.ts.net:443": true },
      Web: { "mac.tailnet.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:18789" } } } },
    }),
  );
} else {
  process.stdout.write("Press Ctrl+C to exit.\n");
  setInterval(() => {}, 1000);
}

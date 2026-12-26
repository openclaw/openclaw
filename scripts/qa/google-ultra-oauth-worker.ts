import { runGoogleUltraOAuthProbe } from "./google-ultra-oauth-probe.js";

process.umask(0o077);
process.exitCode = await runGoogleUltraOAuthProbe(process.argv[2] ?? "");

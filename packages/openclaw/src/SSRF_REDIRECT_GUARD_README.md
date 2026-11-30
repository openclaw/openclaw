# SSRF Redirect & DNS-Rebinding Guard

Complements PR #209528 (IDN/homograph bypass).

## Threats closed
1. **Redirect-chain SSRF** — allow-listed URL 302-redirects to 127.0.0.1 or 169.254.169.254; validator only checked initial host.
2. **DNS rebinding (TOCTOU)** — DNS returns public IP at validation, private IP at connect.

## Usage
```
import { ssrfSafeFetch, validateTarget, isBlockedIp } from "./ssrf-redirect-guard";

// Wrap outbound fetches:
const res = await ssrfSafeFetch(url, {
  allowedHosts: policy.allowedHosts,
  blockedHosts: policy.blockedHosts,
  maxRedirects: 5,
});

// Pin resolved IP to defeat rebinding:
const { ip } = await resolveAndPinIp(hostname);
```

## Tests
- metadata IP blocked
- localhost blocked
- 10/8, 172.16/12, 192.168/16, 127/8 blocked
- public IP allowed
- allow-list enforcement
- rebinding host resolution blocked

## References
- OWASP SSRF Prevention
- CWE-918
- Prior PR #209528

## Bounty
Paid $100-300. Payout: PayPal buidangvinhquang@gmail.com.
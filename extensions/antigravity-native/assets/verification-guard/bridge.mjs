import { continueVerification } from "./handoff.mjs";

const hash = location.hash;
const status = document.getElementById("status");
try {
  const ready = /^#ready\/([1-9][0-9]{0,4})\/([a-f0-9]{48})$/u.exec(hash);
  if (ready && Number(ready[1]) <= 65_535) {
    const response = await fetch("http://127.0.0.1:" + ready[1] + "/handoff/" + ready[2], {
      method: "GET",
      redirect: "error",
      cache: "no-store",
      credentials: "omit",
    });
    if (!response.ok) {
      throw new Error("Private browser readiness expired.");
    }
    status.textContent = "Private browser ready.";
  } else {
    await continueVerification({
      hash,
      extensionId: chrome.runtime.id,
      setRules: (rules) => chrome.declarativeNetRequest.updateSessionRules(rules),
      receive: fetch,
      open: (url) => location.replace(url),
    });
  }
} catch {
  status.textContent =
    "Could not open the private Google verification page. Return to Models to try again.";
}

const endpoint = "https://accounts.google.com";
const imagePath = "/images/branding/googlelogo/2x/googlelogo_color_74x24dp.png";
const types = [
  "main_frame",
  "sub_frame",
  "script",
  "image",
  "stylesheet",
  "font",
  "object",
  "xmlhttprequest",
  "ping",
  "csp_report",
  "media",
  "websocket",
  "webtransport",
  "webbundle",
  "other",
];
const ruleIds = [100, 101, 102, 103, 104];
const escape = (literal) => literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

function readTicket(hash, id) {
  const match = /^#([1-9][0-9]{0,4})\/([a-f0-9]{48})$/u.exec(hash);
  const port = Number(match?.[1]);
  if (!(port > 0 && port <= 65_535) || !/^[a-p]{32}$/u.test(id)) {
    throw new Error("Invalid private verification handoff.");
  }
  return "http://127.0.0.1:" + port + "/handoff/" + match[2];
}

export function verificationRules(handoff, extensionId) {
  return [
    {
      id: 100,
      priority: 1,
      action: { type: "block" },
      condition: { regexFilter: "^(https?|wss?)://", resourceTypes: types },
    },
    {
      id: 101,
      priority: 2,
      action: { type: "allow" },
      condition: { regexFilter: "^" + escape(endpoint) + "/", resourceTypes: types },
    },
    {
      id: 102,
      priority: 2,
      action: { type: "allow" },
      condition: {
        regexFilter: "^" + escape("https://ssl.gstatic.com" + imagePath) + "$",
        resourceTypes: ["image"],
        requestMethods: ["get"],
        initiatorDomains: ["accounts.google.com"],
      },
    },
    {
      id: 104,
      priority: 2,
      action: { type: "allow" },
      condition: {
        // Chrome bounds compiled regex size; the service checks the exact 48-byte token.
        regexFilter: "^" + escape(new URL(handoff).origin + "/open/") + "[a-f0-9]+$",
        resourceTypes: ["main_frame"],
        requestMethods: ["get"],
      },
    },
    {
      id: 103,
      priority: 2,
      action: { type: "allow" },
      condition: {
        regexFilter: "^" + escape(handoff) + "$",
        resourceTypes: ["xmlhttprequest"],
        requestMethods: ["get"],
        initiatorDomains: [extensionId],
      },
    },
  ];
}

export async function continueVerification({ hash, extensionId, setRules, receive, open }) {
  const handoff = readTicket(hash, extensionId);
  // Enable the standing rule before asking the service for the action. Even a
  // failed fetch must not leave a reusable loopback exception behind.
  await setRules({ removeRuleIds: ruleIds, addRules: verificationRules(handoff, extensionId) });
  let url;
  try {
    const response = await receive(handoff, {
      method: "GET",
      redirect: "error",
      cache: "no-store",
      credentials: "omit",
    });
    if (!response.ok) {
      throw new Error("The private verification handoff expired.");
    }
    const result = await response.json();
    const target =
      typeof result?.url === "string" && result.url.length <= 8192 && URL.parse(result.url);
    if (
      !target ||
      target.origin !== endpoint ||
      target.username ||
      target.password ||
      target.hash
    ) {
      throw new Error("The private verification destination was refused.");
    }
    url = target.href;
  } finally {
    await setRules({ removeRuleIds: [103] });
  }
  open(url);
}

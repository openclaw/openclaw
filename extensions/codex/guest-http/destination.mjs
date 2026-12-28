import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import policy from "./address-policy.json" with { type: "json" };

function subnets(ranges, family) {
  const list = new BlockList();
  for (const range of ranges) {
    const [network, prefix] = range.split("/");
    list.addSubnet(network, Number(prefix), family);
  }
  return list;
}

function familyRules(reference, application, family) {
  return {
    special: subnets([...reference.special, ...application], family),
    private: subnets(reference.private, family),
    exceptions: subnets(reference.privateExceptions, family),
  };
}

const rules = {
  ipv4: familyRules(policy.ipv4, policy.application.ipv4, "ipv4"),
  ipv6: familyRules(policy.ipv6, policy.application.ipv6, "ipv6"),
};

function blockedByRules(address, family) {
  const { special, private: privateRanges, exceptions } = rules[family];
  return (
    special.check(address, family) ||
    (privateRanges.check(address, family) && !exceptions.check(address, family))
  );
}

function ipv6Words(address) {
  // WHATWG URL serialization expands dotted suffixes into hex before we read transition addresses.
  const compressed = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const [left, right] = compressed.split("::");
  const words = (part) => (part ? part.split(":").map((word) => Number.parseInt(word, 16)) : []);
  const first = words(left);
  if (right === undefined) {
    return first;
  }
  const last = words(right);
  return [...first, ...Array(8 - first.length - last.length).fill(0), ...last];
}

function ipv4FromWords(high, low) {
  return `${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`;
}

function embeddedIpv4(words) {
  const [a, b, c, d, e, f, g, h] = words;
  if (a === 0x2002) {
    return ipv4FromWords(b, c);
  }
  if (a === 0x2001 && b === 0) {
    return ipv4FromWords(g ^ 0xffff, h ^ 0xffff);
  }
  const compatible = a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0;
  const translated =
    a === 0x64 && b === 0xff9b && (c === 0 || c === 1) && d === 0 && e === 0 && f === 0;
  const isatap = (e & 0xfcff) === 0 && f === 0x5efe;
  return compatible || translated || isatap ? ipv4FromWords(g, h) : undefined;
}

export function isBlockedGuestAddress(address) {
  const version = isIP(address);
  if (version === 4) {
    return blockedByRules(address, "ipv4");
  }
  if (version !== 6 || address.includes("%")) {
    return true;
  }
  const words = ipv6Words(address);
  // CPython 3.13 delegates address classification for mapped addresses to the embedded IPv4 address.
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) {
    return blockedByRules(ipv4FromWords(words[6], words[7]), "ipv4");
  }
  const embedded = embeddedIpv4(words);
  return (
    (embedded !== undefined && blockedByRules(embedded, "ipv4")) || blockedByRules(address, "ipv6")
  );
}

export async function resolveGuestDestination(url) {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("http/request only supports http and https URLs");
  }
  const name = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (
    !name ||
    policy.application.blockedHostnames.includes(name) ||
    policy.application.blockedHostnameSuffixes.some((suffix) => name.endsWith(suffix)) ||
    (isIP(name) && isBlockedGuestAddress(name))
  ) {
    throw new Error("Blocked hostname or private/internal/special-use IP address");
  }

  const addresses = await lookup(name, { all: true });
  if (!addresses.length || addresses.some(({ address }) => isBlockedGuestAddress(address))) {
    throw new Error("Blocked: resolves to private/internal/special-use IP address");
  }
  // The request uses exactly the guest resolution admitted for this hop.
  return (hostname, options, callback) => {
    const family = options.family;
    const eligible = family ? addresses.filter((entry) => entry.family === family) : addresses;
    if (hostname.replace(/\.+$/, "").toLowerCase() !== name || !eligible.length) {
      callback(new Error("No admitted address for sandbox http/request"));
    } else if (options.all) {
      callback(null, eligible);
    } else {
      callback(null, eligible[0].address, eligible[0].family);
    }
  };
}

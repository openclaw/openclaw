import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import ipaddr from "ipaddr.js";

export type ParsedIpAddress = ipaddr.IPv4 | ipaddr.IPv6;
type Ipv4Range = ReturnType<ipaddr.IPv4["range"]>;
type Ipv6Range = ReturnType<ipaddr.IPv6["range"]>;
type Ipv6Hextets = readonly [number, number, number, number, number, number, number, number];

function expectIpv6Hextets(parts: readonly number[]): Ipv6Hextets {
  const [a, b, c, d, e, f, g, h] = parts;
  if (
    a === undefined ||
    b === undefined ||
    c === undefined ||
    d === undefined ||
    e === undefined ||
    f === undefined ||
    g === undefined ||
    h === undefined
  ) {
    throw new Error("expected IPv6 address to expose 8 hextets");
  }
  return [a, b, c, d, e, f, g, h];
}

const BLOCKED_IPV4_SPECIAL_USE_RANGES = new Set<Ipv4Range>([
  "unspecified",
  "broadcast",
  "multicast",
  "linkLocal",
  "loopback",
  "carrierGradeNat",
  "private",
  "reserved",
]);

const PRIVATE_OR_LOOPBACK_IPV4_RANGES = new Set<Ipv4Range>([
  "loopback",
  "private",
  "linkLocal",
  "carrierGradeNat",
]);

const PRIVATE_OR_LOOPBACK_IPV6_RANGES = new Set<string>([
  "unspecified",
  "loopback",
  "linkLocal",
  "uniqueLocal",
  "multicast",
  "reserved",
  "benchmarking",
  "discard",
  "orchid2",
  "deprecatedSiteLocal",
]);

const UNBLOCKED_IPV6_RANGES = new Set<Ipv6Range>([
  "unicast",
  "ipv4Mapped",
  "rfc6145",
  "rfc6052",
  "6to4",
  "teredo",
]);
const RFC2544_BENCHMARK_PREFIX: [ipaddr.IPv4, number] = [ipaddr.IPv4.parse("198.18.0.0"), 15];
const CLOUD_METADATA_IP_ADDRESSES = new Set(["100.100.100.200", "fd00:ec2::254"]);
export type Ipv4SpecialUseBlockOptions = {
  allowRfc2544BenchmarkRange?: boolean;
};

export type Ipv6SpecialUseBlockOptions = {
  allowUniqueLocalRange?: boolean;
};

export function isIpv4Address(address: ParsedIpAddress): address is ipaddr.IPv4 {
  return address.kind() === "ipv4";
}

export function isIpv6Address(address: ParsedIpAddress): address is ipaddr.IPv6 {
  return address.kind() === "ipv6";
}

function normalizeIpv4MappedAddress(address: ParsedIpAddress): ParsedIpAddress {
  return isIpv6Address(address) && address.isIPv4MappedAddress()
    ? address.toIPv4Address()
    : address;
}

function normalizeIpParseInput(raw: string | undefined): string | undefined {
  const trimmed = normalizeOptionalString(raw);
  if (!trimmed) {
    return undefined;
  }
  return trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
}

export function parseCanonicalIpAddress(raw: string | undefined): ParsedIpAddress | undefined {
  const normalized = normalizeIpParseInput(raw);
  if (!normalized) {
    return undefined;
  }
  const isCanonical =
    ipaddr.IPv4.isValidFourPartDecimal(normalized) || ipaddr.IPv6.isValid(normalized);
  return isCanonical ? ipaddr.parse(normalized) : undefined;
}

export function parseLooseIpAddress(raw: string | undefined): ParsedIpAddress | undefined {
  const normalized = normalizeIpParseInput(raw);
  if (!normalized) {
    return undefined;
  }
  return ipaddr.isValid(normalized) ? ipaddr.parse(normalized) : undefined;
}

export function normalizeIpAddress(raw: string | undefined): string | undefined {
  return parseNormalizedIpAddress(raw)?.toString();
}

export function parseNormalizedIpAddress(raw: string | undefined): ParsedIpAddress | undefined {
  const parsed = parseCanonicalIpAddress(raw);
  if (!parsed) {
    return undefined;
  }
  const normalized = normalizeIpv4MappedAddress(parsed);
  if (isIpv6Address(normalized) && normalized.zoneId) {
    normalized.zoneId = normalized.zoneId.toLowerCase();
  }
  return normalized;
}

export function isCanonicalDottedDecimalIPv4(raw: string | undefined): boolean {
  const normalized = normalizeIpParseInput(raw);
  return normalized !== undefined && ipaddr.IPv4.isValidFourPartDecimal(normalized);
}

export function isLegacyIpv4Literal(raw: string | undefined): boolean {
  const normalized = normalizeIpParseInput(raw);
  if (!normalized || normalized.includes(":")) {
    return false;
  }
  if (isCanonicalDottedDecimalIPv4(normalized)) {
    return false;
  }
  const parts = normalized.split(".");
  return (
    parts.length <= 4 && parts.every((part) => /^[0-9]+$/.test(part) || /^0x[0-9a-f]+$/i.test(part))
  );
}

export function isLoopbackIpAddress(raw: string | undefined): boolean {
  const parsed = parseCanonicalIpAddress(raw);
  if (!parsed) {
    return false;
  }
  const normalized = normalizeIpv4MappedAddress(parsed);
  return normalized.range() === "loopback";
}

export function isLinkLocalIpAddress(raw: string | undefined): boolean {
  const parsed = parseLooseIpAddress(raw);
  if (!parsed) {
    return false;
  }
  const normalized = normalizeIpv4MappedAddress(parsed);
  if (isIpv4Address(normalized)) {
    return normalized.range() === "linkLocal";
  }
  const embeddedIpv4 = extractEmbeddedIpv4FromIpv6(normalized);
  if (embeddedIpv4?.range() === "linkLocal") {
    return true;
  }
  return normalized.range() === "linkLocal";
}

export function isUnspecifiedIpAddress(raw: string | undefined): boolean {
  const parsed = parseCanonicalIpAddress(raw);
  if (!parsed || parsed.range() === "loopback") {
    return false;
  }
  const normalized = isIpv6Address(parsed)
    ? (extractEmbeddedIpv4FromIpv6(parsed) ?? parsed)
    : parsed;
  return normalized.range() === "unspecified";
}

export function isCloudMetadataIpAddress(raw: string | undefined): boolean {
  const parsed = parseLooseIpAddress(raw);
  if (!parsed) {
    return false;
  }
  const normalized = normalizeIpv4MappedAddress(parsed);
  if (isIpv6Address(normalized)) {
    const embeddedIpv4 = extractEmbeddedIpv4FromIpv6(normalized);
    if (embeddedIpv4 && CLOUD_METADATA_IP_ADDRESSES.has(embeddedIpv4.toString())) {
      return true;
    }
  }
  return CLOUD_METADATA_IP_ADDRESSES.has(normalized.toString());
}

export function isPrivateOrLoopbackIpAddress(raw: string | undefined): boolean {
  const parsed = parseCanonicalIpAddress(raw);
  if (!parsed) {
    return false;
  }
  const normalized = normalizeIpv4MappedAddress(parsed);
  if (isIpv4Address(normalized)) {
    return PRIVATE_OR_LOOPBACK_IPV4_RANGES.has(normalized.range());
  }
  if (
    PRIVATE_OR_LOOPBACK_IPV6_RANGES.has(normalized.range()) ||
    isRfc8215Nat64LocalUseAddress(normalized)
  ) {
    return true;
  }
  const embeddedIpv4 = extractEmbeddedIpv4FromIpv6(normalized);
  return embeddedIpv4 ? PRIVATE_OR_LOOPBACK_IPV4_RANGES.has(embeddedIpv4.range()) : false;
}

export function isRfc8215LocalUseNat64Ipv6Address(raw: string | undefined): boolean {
  const parsed = parseCanonicalIpAddress(raw);
  return Boolean(parsed && isIpv6Address(parsed) && isRfc8215Nat64LocalUseAddress(parsed));
}

export function isBlockedSpecialUseIpv6Address(
  address: ipaddr.IPv6,
  options: Ipv6SpecialUseBlockOptions = {},
): boolean {
  const range = address.range();
  if (isRfc8215Nat64LocalUseAddress(address)) {
    return true;
  }
  if (isCloudMetadataIpAddress(address.toString())) {
    return true;
  }
  if (range === "uniqueLocal" && options.allowUniqueLocalRange === true) {
    return false;
  }
  return !UNBLOCKED_IPV6_RANGES.has(range);
}

export function isRfc1918Ipv4Address(raw: string | undefined): boolean {
  return parseCanonicalIpAddress(raw)?.range() === "private";
}

export function isCarrierGradeNatIpv4Address(raw: string | undefined): boolean {
  return parseCanonicalIpAddress(raw)?.range() === "carrierGradeNat";
}

export function isBlockedSpecialUseIpv4Address(
  address: ipaddr.IPv4,
  options: Ipv4SpecialUseBlockOptions = {},
): boolean {
  const inRfc2544BenchmarkRange = address.match(RFC2544_BENCHMARK_PREFIX);
  if (inRfc2544BenchmarkRange && options.allowRfc2544BenchmarkRange === true) {
    return false;
  }
  return BLOCKED_IPV4_SPECIAL_USE_RANGES.has(address.range()) || inRfc2544BenchmarkRange;
}

/**
 * Classifies a normalized host string when it is an IP literal (canonical,
 * malformed IPv6, or legacy non-canonical IPv4). Returns `true` if blocked,
 * `false` if an allowed public IP literal, or `undefined` for non-IP hostnames.
 */
export function classifyBlockedIpLiteral(
  normalized: string,
  options?: Ipv4SpecialUseBlockOptions & Ipv6SpecialUseBlockOptions,
): boolean | undefined {
  const strictIp = parseCanonicalIpAddress(normalized);
  if (strictIp) {
    if (isIpv4Address(strictIp)) {
      return isBlockedSpecialUseIpv4Address(strictIp, options);
    }
    if (isBlockedSpecialUseIpv6Address(strictIp, options)) {
      return true;
    }
    const embeddedIpv4 = extractEmbeddedIpv4FromIpv6(strictIp);
    return embeddedIpv4 ? isBlockedSpecialUseIpv4Address(embeddedIpv4, options) : false;
  }
  // Security-critical parse failures should fail closed for any malformed IPv6 literal.
  if (normalized.includes(":") && !parseLooseIpAddress(normalized)) {
    return true;
  }
  if (!isCanonicalDottedDecimalIPv4(normalized) && isLegacyIpv4Literal(normalized)) {
    return true;
  }
  return undefined;
}

function decodeIpv4FromHextets(high: number, low: number): ipaddr.IPv4 {
  const octets: [number, number, number, number] = [
    (high >>> 8) & 0xff,
    high & 0xff,
    (low >>> 8) & 0xff,
    low & 0xff,
  ];
  return ipaddr.IPv4.parse(octets.join("."));
}

function isRfc8215Nat64LocalUseAddress(address: ipaddr.IPv6): boolean {
  const parts = expectIpv6Hextets(address.parts);
  return parts[0] === 0x0064 && parts[1] === 0xff9b && parts[2] === 0x0001;
}

export function extractEmbeddedIpv4FromIpv6(address: ipaddr.IPv6): ipaddr.IPv4 | undefined {
  const parts = expectIpv6Hextets(address.parts);
  switch (address.range()) {
    case "ipv4Mapped":
      return address.toIPv4Address();
    case "rfc6145":
      return decodeIpv4FromHextets(parts[6], parts[7]);
    case "rfc6052":
      if (isRfc8215Nat64LocalUseAddress(address)) {
        return undefined;
      }
      return decodeIpv4FromHextets(parts[6], parts[7]);
    case "6to4":
      return decodeIpv4FromHextets(parts[1], parts[2]);
    case "teredo":
      return decodeIpv4FromHextets(parts[6] ^ 0xffff, parts[7] ^ 0xffff);
    default:
      break;
  }

  const isIpv4Compatible =
    parts[0] === 0 &&
    parts[1] === 0 &&
    parts[2] === 0 &&
    parts[3] === 0 &&
    parts[4] === 0 &&
    parts[5] === 0;
  const isIsatap = (parts[4] & 0xfcff) === 0 && parts[5] === 0x5efe;
  if (isIpv4Compatible || isIsatap) {
    return decodeIpv4FromHextets(parts[6], parts[7]);
  }
  return undefined;
}

export function parseIpAddressOrCidr(
  raw: string | undefined,
): [ParsedIpAddress, number?] | undefined {
  const candidate = normalizeOptionalString(raw);
  if (!candidate) {
    return undefined;
  }
  if (!candidate.includes("/")) {
    const exact = parseCanonicalIpAddress(candidate);
    return exact ? [exact] : undefined;
  }
  try {
    return ipaddr.parseCIDR(candidate);
  } catch {
    return undefined;
  }
}

export function isIpInCidr(ip: string, cidr: string): boolean {
  const normalizedIp = parseCanonicalIpAddress(ip);
  const range = parseIpAddressOrCidr(cidr);
  return isParsedIpInCidr(normalizedIp, range);
}

export function isParsedIpInCidr(
  ip: ParsedIpAddress | undefined,
  range: ReturnType<typeof parseIpAddressOrCidr>,
): boolean {
  if (!ip || !range) {
    return false;
  }
  const [baseAddress, prefixLength] = range;
  const comparableIp = normalizeIpv4MappedAddress(ip);
  const comparableBase = normalizeIpv4MappedAddress(baseAddress);
  if (prefixLength === undefined) {
    return (
      comparableIp.kind() === comparableBase.kind() &&
      comparableIp.toString() === comparableBase.toString()
    );
  }
  if (isIpv4Address(comparableIp) && isIpv4Address(comparableBase)) {
    const ipv4PrefixLength = isIpv6Address(baseAddress)
      ? Math.max(0, prefixLength - 96)
      : prefixLength;
    return comparableIp.match([comparableBase, ipv4PrefixLength]);
  }
  if (isIpv6Address(comparableIp) && isIpv6Address(comparableBase)) {
    return comparableIp.match([comparableBase, prefixLength]);
  }
  return false;
}

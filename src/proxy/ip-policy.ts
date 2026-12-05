import ipaddr from 'ipaddr.js';

/**
 * Which addresses the gateway may connect to. One small module so the whole
 * SSRF policy can be read, and tested, in one place.
 *
 * Default: only ranges ipaddr.js calls "unicast", i.e. public addresses.
 * With allowPrivateNetwork: also private (10/8, 172.16/12, 192.168/16),
 * unique local (fc00::/7), loopback and carrier-grade NAT (100.64/10).
 * Everything else is always blocked, including link-local (169.254/16 and
 * fe80::/10, which hold the cloud metadata services) and fd00:ec2::254.
 */
const PRIVATE_NETWORK_RANGES: ReadonlySet<string> = new Set([
  'private',
  'uniqueLocal',
  'loopback',
  'carrierGradeNat',
]);

const DESCRIPTIONS: Readonly<Record<string, string>> = {
  private: 'a private address',
  uniqueLocal: 'a unique local address',
  loopback: 'a loopback address',
  carrierGradeNat: 'a carrier-grade NAT address',
  linkLocal: 'a link-local address',
  unspecified: 'an unspecified address',
  multicast: 'a multicast address',
  broadcast: 'a broadcast address',
  reserved: 'a reserved address',
};

/** AWS's IPv6 instance metadata endpoint; inside fc00::/7, so the opt-in alone would allow it. */
const AWS_IPV6_METADATA = ipaddr.parse('fd00:ec2::254');
/** Deprecated IPv4-compatible IPv6 (::a.b.c.d); ipaddr.js calls it unicast, but it embeds IPv4. */
const IPV4_COMPATIBLE = ipaddr.parseCIDR('::/96');

/**
 * Returns why the gateway must not connect to `address` (for example
 * "a link-local address"), or undefined when it may.
 */
export function blockedAddressReason(
  address: string,
  allowPrivateNetwork: boolean,
): string | undefined {
  if (!ipaddr.isValid(address)) return 'not an IP address';
  // process() turns ::ffff:a.b.c.d into a.b.c.d, so mapped addresses get the IPv4 rules.
  const ip = ipaddr.process(address);
  const range = ip.range();

  if (ip.kind() === 'ipv6') {
    const v6 = ip as ipaddr.IPv6;
    if (v6.toNormalizedString() === AWS_IPV6_METADATA.toNormalizedString()) {
      return 'a cloud metadata address';
    }
    if (range === 'unicast' && v6.match(IPV4_COMPATIBLE)) {
      return 'an IPv4-compatible IPv6 address';
    }
  }

  if (range === 'unicast') return undefined;
  if (allowPrivateNetwork && PRIVATE_NETWORK_RANGES.has(range)) return undefined;
  return DESCRIPTIONS[range] ?? `a special-purpose address (${range})`;
}

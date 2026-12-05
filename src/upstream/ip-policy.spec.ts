import { blockedAddressReason } from './ip-policy';

describe('blockedAddressReason', () => {
  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '93.184.216.34',
    '2001:4860:4860::8888',
    '2606:4700:4700::1111',
    '::ffff:8.8.8.8',
  ])('allows public %s with and without the opt-in', (address) => {
    expect(blockedAddressReason(address, false)).toBeUndefined();
    expect(blockedAddressReason(address, true)).toBeUndefined();
  });

  it.each([
    ['10.1.2.3', 'a private address'],
    ['172.16.0.1', 'a private address'],
    ['172.31.255.255', 'a private address'],
    ['192.168.1.1', 'a private address'],
    ['127.0.0.1', 'a loopback address'],
    ['127.1.2.3', 'a loopback address'],
    ['100.64.0.1', 'a carrier-grade NAT address'],
    ['::1', 'a loopback address'],
    ['fc00::1', 'a unique local address'],
    ['fd12:3456::1', 'a unique local address'],
    ['::ffff:127.0.0.1', 'a loopback address'],
    ['::ffff:10.0.0.1', 'a private address'],
  ])('blocks %s by default and allows it with the opt-in', (address, reason) => {
    expect(blockedAddressReason(address, false)).toBe(reason);
    expect(blockedAddressReason(address, true)).toBeUndefined();
  });

  it.each([
    // Cloud metadata: AWS/GCP/Azure, ECS task metadata, AWS IPv6.
    ['169.254.169.254', 'a link-local address'],
    ['169.254.170.2', 'a link-local address'],
    ['::ffff:169.254.169.254', 'a link-local address'],
    ['fd00:ec2::254', 'a cloud metadata address'],
    ['fe80::1', 'a link-local address'],
    ['0.0.0.0', 'an unspecified address'],
    ['::', 'an unspecified address'],
    ['224.0.0.1', 'a multicast address'],
    ['ff02::1', 'a multicast address'],
    ['255.255.255.255', 'a broadcast address'],
    ['240.0.0.1', 'a reserved address'],
    ['192.0.2.1', 'a reserved address'],
    // Ranges that embed an IPv4 address the gateway would otherwise not check.
    ['::7f00:1', 'an IPv4-compatible IPv6 address'],
    ['64:ff9b::7f00:1', 'a special-purpose address (rfc6052)'],
    ['2002:7f00:1::', 'a special-purpose address (6to4)'],
    ['not-an-ip', 'not an IP address'],
  ])('always blocks %s, even with the opt-in', (address, reason) => {
    expect(blockedAddressReason(address, false)).toBe(reason);
    expect(blockedAddressReason(address, true)).toBe(reason);
  });
});

const CDP_PORTS = [9222, 9333] as const;

type DebugEndpoint = { readonly address: string; readonly port: number };

/** Render the offline fixture. Its ports and UIDs are literals, independent of the host. */
export function renderDestinationRules(endpoints: readonly DebugEndpoint[]): string {
  if (endpoints.length !== CDP_PORTS.length || !CDP_PORTS.every((port) =>
    endpoints.some((endpoint) => endpoint?.address === '127.0.0.1' && endpoint.port === port))) {
    throw new Error('invalid managed CDP endpoints');
  }

  const lines = [
    'table inet lms_test {',
    '  set devices_v4 { type ipv4_addr; elements = { 192.0.2.1 }; }',
    '  set devices_v6 { type ipv6_addr; elements = { 2001:db8::1 }; }',
    '  chain output {',
    '    type filter hook output priority filter; policy accept;',
  ];
  for (const [loopback, devices] of [
    ['ip daddr 127.0.0.0/8', 'ip daddr @devices_v4'],
    ['ip6 daddr ::1', 'ip6 daddr @devices_v6'],
  ]) {
    // Test identities: lms, browser, first agent, second agent, kvm-mcp.
    for (const [destination, owners] of [
      [`${loopback} tcp dport { ${CDP_PORTS.join(', ')} }`, '60001'],
      [`${loopback} tcp dport 49152`, '{ 60002, 60003 }'],
      [`${loopback} tcp dport 49153`, '{ 60002, 60004 }'],
      [`${devices} tcp dport { 22, 443 }`, '60005'],
    ]) {
      const opening = `    ${destination} tcp flags & (fin | syn | rst | ack) == syn`;
      lines.push(`${opening} meta skuid ${owners} accept`, `${opening} reject with tcp reset`);
    }
  }
  return [...lines, '  }', '}', ''].join('\n');
}

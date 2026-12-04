import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderDestinationRules } from '../src/destination-rules.ts';

const fixed = [
  { address: '127.0.0.1', port: 9222 },
  { address: '127.0.0.1', port: 9333 },
];

test('should render paired UID allow and TCP reset rules for every destination class', () => {
  const expected = `table inet lms_test {
  set devices_v4 { type ipv4_addr; elements = { 192.0.2.1 }; }
  set devices_v6 { type ipv6_addr; elements = { 2001:db8::1 }; }
  chain output {
    type filter hook output priority filter; policy accept;
    ip daddr 127.0.0.0/8 tcp dport { 9222, 9333 } tcp flags & (fin | syn | rst | ack) == syn meta skuid 60001 accept
    ip daddr 127.0.0.0/8 tcp dport { 9222, 9333 } tcp flags & (fin | syn | rst | ack) == syn reject with tcp reset
    ip daddr 127.0.0.0/8 tcp dport 49152 tcp flags & (fin | syn | rst | ack) == syn meta skuid { 60002, 60003 } accept
    ip daddr 127.0.0.0/8 tcp dport 49152 tcp flags & (fin | syn | rst | ack) == syn reject with tcp reset
    ip daddr 127.0.0.0/8 tcp dport 49153 tcp flags & (fin | syn | rst | ack) == syn meta skuid { 60002, 60004 } accept
    ip daddr 127.0.0.0/8 tcp dport 49153 tcp flags & (fin | syn | rst | ack) == syn reject with tcp reset
    ip daddr @devices_v4 tcp dport { 22, 443 } tcp flags & (fin | syn | rst | ack) == syn meta skuid 60005 accept
    ip daddr @devices_v4 tcp dport { 22, 443 } tcp flags & (fin | syn | rst | ack) == syn reject with tcp reset
    ip6 daddr ::1 tcp dport { 9222, 9333 } tcp flags & (fin | syn | rst | ack) == syn meta skuid 60001 accept
    ip6 daddr ::1 tcp dport { 9222, 9333 } tcp flags & (fin | syn | rst | ack) == syn reject with tcp reset
    ip6 daddr ::1 tcp dport 49152 tcp flags & (fin | syn | rst | ack) == syn meta skuid { 60002, 60003 } accept
    ip6 daddr ::1 tcp dport 49152 tcp flags & (fin | syn | rst | ack) == syn reject with tcp reset
    ip6 daddr ::1 tcp dport 49153 tcp flags & (fin | syn | rst | ack) == syn meta skuid { 60002, 60004 } accept
    ip6 daddr ::1 tcp dport 49153 tcp flags & (fin | syn | rst | ack) == syn reject with tcp reset
    ip6 daddr @devices_v6 tcp dport { 22, 443 } tcp flags & (fin | syn | rst | ack) == syn meta skuid 60005 accept
    ip6 daddr @devices_v6 tcp dport { 22, 443 } tcp flags & (fin | syn | rst | ack) == syn reject with tcp reset
  }
}
`;
  assert.equal(renderDestinationRules(fixed), expected);
  assert.equal(renderDestinationRules([...fixed].reverse()), expected);
});

test('should refuse policies that depart from the fixed managed CDP endpoints', () => {
  for (const [reason, endpoints] of [
    ['additional port', [...fixed, { address: '127.0.0.1', port: 9444 }]],
    ['replacement port', [fixed[0], { address: '127.0.0.1', port: 9444 }]],
    ['automatic port', [fixed[0], { address: '127.0.0.1', port: 0 }]],
    ['extra automatic port', [...fixed, { address: '127.0.0.1', port: 0 }]],
    ['duplicate endpoint', [fixed[0], fixed[0]]],
    ['missing endpoint', [fixed[0]]],
    ['IPv6 managed listener', [fixed[0], { address: '::1', port: 9333 }]],
    ['non-loopback listener', [fixed[0], { address: '192.0.2.1', port: 9333 }]],
  ] as const) {
    assert.throws(() => renderDestinationRules(endpoints), /invalid managed CDP endpoints/, reason);
  }
});

// Authority (Host) parsing for the single-listener dispatcher (annex 5.2).
// Returns the normalized hostname, or null when the request must be refused
// before any module code runs. Host ownership selection itself stays with
// the library selector consumed by H-4b; this file only normalizes.

// Status the dispatcher answers for a refusal (DS-2, DS-6).
export const REFUSED_AUTHORITY_STATUS = 421;

const labelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// A label that reads as a number (decimal, or hex with a 0x prefix, after
// lowercasing). An authority whose labels are all numeric is an IP address
// literal in some form, never a hostname.
const numericLabelPattern = /^(?:0x[0-9a-f]+|[0-9]+)$/;

export function parseAuthority(distinctHost: readonly string[] | undefined): string | null {
  if (!distinctHost || distinctHost.length !== 1) return null;
  // Refuse non-ASCII before lowercasing: Unicode folding can turn a
  // non-ASCII character into ASCII letters (e.g. U+212A folds to "k").
  if (/[^\x00-\x7F]/.test(distinctHost[0])) return null;
  let authority = distinctHost[0].toLowerCase();
  if (authority.endsWith(':443')) authority = authority.slice(0, -4);
  else if (authority.includes(':')) return null;
  if (authority.length === 0 || authority.length > 253) return null;
  const labels = authority.split('.');
  if (labels.some((label) => !labelPattern.test(label))) return null;
  // Refuse every numeric address form, not only canonical dotted quads:
  // shortened (127.1), integer (2130706433), leading-zero octets and hex
  // parts (0x7f.0.0.1) all name an address to other parsers.
  if (labels.every((label) => numericLabelPattern.test(label))) return null;
  return authority;
}

// Rate-limit keys derived from the client IP (#10).

/**
 * The registration limiter's key for a client IP: an IPv6 address's /64 prefix, so one
 * host can't get a fresh budget per address by rotating through its own /64 (ISPs and
 * hosts hand out at least a /64 per customer). IPv4, IPv4-mapped IPv6, anything that
 * doesn't parse as IPv6, and addresses whose /64 is all zeros are returned unchanged.
 * Only the registration limit uses this: a /64 can be shared by several hosted ntfy
 * servers, so the poll limits stay per address.
 */
export function registrationRateKey(ip: string): string {
  const groups = ipv6Groups(ip);
  if (!groups) return ip;
  const prefix = groups.slice(0, 4);
  if (prefix.every((g) => g === 0)) return ip;
  return prefix.map((g) => g.toString(16)).join(":") + "::/64";
}

/** The eight 16-bit groups of an IPv6 address, or null if it isn't one. */
function ipv6Groups(ip: string): number[] | null {
  if (!ip.includes(":")) return null;
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string | undefined): string[] => (part ? part.split(":") : []);
  const head = parse(halves[0]);
  const tail = parse(halves[1]);
  // A trailing dotted IPv4 part fills the last two groups.
  const last = tail.length > 0 ? tail : head;
  if (last.length > 0 && last[last.length - 1]!.includes(".")) {
    last.splice(last.length - 1, 1, "0", "0");
  }
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (!all.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  return all.map((g) => parseInt(g, 16));
}

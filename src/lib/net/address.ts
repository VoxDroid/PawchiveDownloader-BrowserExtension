/**
 * Whether an address leads to the public internet, as far as its text shows.
 * The same rules as in the desktop app (`hosts/mod.rs`), so both list the same
 * links of a post.
 */

/** Names that only mean something on this computer or the local network. */
const LOCAL_NAMES = ['localhost', 'local', 'internal', 'intranet', 'lan', 'home.arpa'];

/** Not this computer, the local network, a carrier's shared space or a reserved range. */
function isPublicV4([a, b, c]: readonly number[]): boolean {
  const [first, second, third] = [a!, b!, c!];
  return !(
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 100 && second >= 64 && second < 128) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second < 32) ||
    (first === 192 && second === 0 && (third === 0 || third === 2)) ||
    (first === 192 && second === 168) ||
    (first === 198 && (second === 18 || second === 19)) ||
    (first === 198 && second === 51 && third === 100) ||
    (first === 203 && second === 0 && third === 113) ||
    first >= 224
  );
}

/** The eight numbers of an IPv6 address, as the URL parser writes one. */
function groupsOf(address: string): number[] {
  const [head, tail] = address.split('::');
  const read = (part: string | undefined) =>
    part ? part.split(':').map((group) => Number.parseInt(group, 16)) : [];
  const [before, after] = [read(head), read(tail)];
  return [...before, ...Array<number>(8 - before.length - after.length).fill(0), ...after];
}

/** Forms that carry an IPv4 address are judged by that. */
function isPublicV6(groups: readonly number[]): boolean {
  const [first, second, third] = groups as [number, number, number];
  const v4 = (high: number, low: number) =>
    isPublicV4([high >> 8, high & 0xff, low >> 8, low & 0xff]);
  const [high, low] = [groups[6]!, groups[7]!];
  const zeros = (from: number, to: number) => groups.slice(from, to).every((g) => g === 0);
  if (zeros(0, 5) && groups[5] === 0xffff) return v4(high, low);
  if (zeros(0, 6)) return false;
  // NAT64, 6to4 and Teredo (where the address is inverted).
  if (first === 0x64 && second === 0xff9b) return zeros(2, 6) ? v4(high, low) : third !== 1;
  if (first === 0x2002) return v4(second, third);
  if (first === 0x2001 && second === 0) return v4(high ^ 0xffff, low ^ 0xffff);
  if (first === 0x2001 && second === 0xdb8) return false;
  // Unique local, link-local, the old site-local, multicast.
  return (
    (first & 0xfe00) !== 0xfc00 &&
    (first & 0xffc0) !== 0xfe80 &&
    (first & 0xffc0) !== 0xfec0 &&
    (first & 0xff00) !== 0xff00
  );
}

/** For an `http(s)` address: the parser writes every form of a number the same way. */
export function isPublicHost({ hostname }: URL): boolean {
  if (hostname.startsWith('[')) return isPublicV6(groupsOf(hostname.slice(1, -1)));
  if (/^[\d.]+$/.test(hostname)) return isPublicV4(hostname.split('.').map(Number));
  const name = hostname.replace(/\.+$/, '');
  // A single word ("http://router/") is looked up on the local network.
  return name.includes('.') && !LOCAL_NAMES.some((n) => name === n || name.endsWith(`.${n}`));
}

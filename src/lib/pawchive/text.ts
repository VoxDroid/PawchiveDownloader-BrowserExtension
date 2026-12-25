const NAMED: Record<string, string> = {
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  nbsp: ' ',
};

const ENTITY_RE = /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/gi;

function fromCodePoint(code: number, original: string): string {
  // Out of range and lone surrogate code points stay as written.
  if (!Number.isInteger(code) || code < 1 || code > 0x10ffff) return original;
  if (code >= 0xd800 && code <= 0xdfff) return original;
  return String.fromCodePoint(code);
}

/**
 * Decodes the HTML entities the sites' pages use, in one pass, so text that
 * really contains `&amp;lt;` comes out as `&lt;` and not `<`. Unknown names and
 * invalid numbers are left as they are.
 */
export function decodeEntities(value: string): string {
  return value.replace(ENTITY_RE, (match, dec?: string, hex?: string, name?: string) => {
    if (dec) return fromCodePoint(Number.parseInt(dec, 10), match);
    if (hex) return fromCodePoint(Number.parseInt(hex, 16), match);
    return NAMED[(name as string).toLowerCase()] ?? match;
  });
}

/*
 * A post is a stranger's text and may be very long. Everything here reads it
 * once: an expression that starts over at every unclosed tag would take minutes
 * on a text made for that.
 */

/**
 * Removes every tag, also one that removing another puts together (`<<b>i>`),
 * in one pass.
 */
export function stripTags(html: string): string {
  const kept: string[] = [];
  /** Where in `kept` a `<` stands that may still open a tag. */
  let open: number[] = [];
  for (const piece of html.split(/([<>])/)) {
    if (!piece) continue;
    if (piece === '<') open.push(kept.length);
    else if (piece === '>') {
      const start = open.at(-1);
      if (start !== undefined && /^[a-z!/?]/i.test(kept[start + 1] ?? '')) {
        kept.length = start;
        open.pop();
        continue;
      }
      // This `>` stays, so no `<` before it can close any more.
      open = [];
    }
    kept.push(piece);
  }
  return kept.join('');
}

export interface Tag {
  /** Where its `<` and, one past, its `>` stand. */
  start: number;
  end: number;
  attrs: string;
}

const TAG_TOKENS = {
  a: { open: /<a\b/gi, inside: /<a\b|[<>"']|=\s*["']/gi },
  img: { open: /<img\b/gi, inside: /<img\b|[<>"']|=\s*["']/gi },
};

/**
 * Each `<name ...>` tag, from the start of the text or `from` on. A `>` inside
 * a quoted value does not end it. A tag that is never closed is none, and is
 * read no further than where the next one of its kind starts.
 */
export function* tags(html: string, name: keyof typeof TAG_TOKENS, from = 0): Generator<Tag> {
  const open = new RegExp(TAG_TOKENS[name].open);
  const inside = new RegExp(TAG_TOKENS[name].inside);
  open.lastIndex = from;
  for (let found = open.exec(html); found; found = open.exec(html)) {
    const first = open.lastIndex;
    let quote = '';
    inside.lastIndex = first;
    for (let next = inside.exec(html); next; next = inside.exec(html)) {
      const token = next[0];
      if (token.length > 1 && token.startsWith('<')) break;
      const last = token.at(-1) as string;
      if (quote) {
        if (last === quote) quote = '';
      } else if (token === '>') {
        yield { start: found.index, end: next.index + 1, attrs: html.slice(first, next.index) };
        break;
      } else if (token === '<') break;
      else if (token.startsWith('=')) quote = last;
    }
  }
}

export interface Anchor {
  start: number;
  /** One past its `</a>`. */
  end: number;
  attrs: string;
  inner: string;
}

/**
 * Every `<a ...>...</a>` whose attributes are `wanted`, one after the other:
 * a link inside one already given is part of it.
 */
export function* anchors(
  html: string,
  wanted: (attrs: string) => boolean = () => true,
): Generator<Anchor> {
  const close = /<\/a>/gi;
  let done = 0;
  for (const tag of tags(html, 'a')) {
    if (tag.start < done || !wanted(tag.attrs)) continue;
    close.lastIndex = tag.end;
    const closing = close.exec(html);
    // Nothing closes this link, so nothing closes a later one either.
    if (!closing) return;
    done = closing.index + closing[0].length;
    yield {
      start: tag.start,
      end: done,
      attrs: tag.attrs,
      inner: html.slice(tag.end, closing.index),
    };
  }
}

/** `value` without the characters of `tail` at its end. */
export function trimTail(value: string, tail: RegExp): string {
  let end = value.length;
  while (end > 0 && tail.test(value.charAt(end - 1))) end--;
  return value.slice(0, end);
}

const HREF_ATTR_RE = /href\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

/** Writes each link as its text with the address behind it. */
function writeLinks(html: string): string {
  let out = '';
  let done = 0;
  for (const link of anchors(html, (attrs) => HREF_ATTR_RE.test(attrs))) {
    const found = HREF_ATTR_RE.exec(link.attrs) as RegExpExecArray;
    const href = (found[1] ?? found[2]) as string;
    const label = stripTags(link.inner);
    out += html.slice(done, link.start) + (label && label !== href ? `${label} (${href})` : href);
    done = link.end;
  }
  return out + html.slice(done);
}

/** Converts post body HTML into readable plain text for `content.txt`. */
export function htmlToText(html: string): string {
  const marked = html
    .replace(/\r\n?/g, '\n')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*\/\s*(p|div|h[1-6]|li|blockquote|pre|tr)\s*>/gi, '\n')
    .replace(/<\s*li\b[^<>]*>/gi, '- ');
  return decodeEntities(stripTags(writeLinks(marked)))
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

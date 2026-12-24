/**
 * Matching a compiled wildcard or prefix pattern in time linear in the subject.
 *
 * trilean owns the pattern dialect and compiles it to a regular expression. That expression backtracks over each `*`, so a long input can take long enough that a harness gives up on a hook and lets the call run. This reads the same expression and decides it by finding its literal segments in order.
 */

/** trilean's spelling of an unescaped `*`. A literal `[` is compiled escaped, so this never splits one. */
const ANY = "[\\s\\S]*";

/** trilean's optional tail: the subject ends here, or goes on after a space. */
const TAIL = `(?: ${ANY})?`;

const literal = (compiled: string): string => compiled.replace(/\\(.)/gs, "$1");

/** Match `segments` as a glob: the first anchored at the start, the last at the end, the rest in order between them. */
function matchSegments(text: string, segments: readonly string[]): boolean {
  const first = segments[0] ?? "";
  if (segments.length === 1) return text === first;
  const last = segments[segments.length - 1] ?? "";
  const end = text.length - last.length;
  if (end < first.length || !text.startsWith(first) || !text.endsWith(last)) {
    return false;
  }
  let at = first.length;
  for (const segment of segments.slice(1, -1)) {
    const found = text.indexOf(segment, at);
    if (found === -1 || found + segment.length > end) return false;
    at = found + segment.length;
  }
  return true;
}

/** A predicate deciding what `new RegExp(source)` decides, for a `source` from trilean's `wildcardPattern` or `prefixPattern`. */
export function linearMatcher(source: string): (text: string) => boolean {
  const body = source.slice(1, -1);
  const tailed = body.endsWith(TAIL);
  const segments = (tailed ? body.slice(0, -TAIL.length) : body)
    .split(ANY)
    .map(literal);
  if (!tailed) return (text) => matchSegments(text, segments);
  const continued = [
    ...segments.slice(0, -1),
    `${segments[segments.length - 1] ?? ""} `,
    "",
  ];
  return (text) =>
    matchSegments(text, segments) || matchSegments(text, continued);
}

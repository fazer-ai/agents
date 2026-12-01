// Data inside a block has its angle brackets escaped, so no text it carries can open or close a tag,
// however nested. Removing known tags instead leaves a tag behind once an inner one is cut out. The
// ampersand goes first, so a literal `&lt;` stays distinguishable from an escaped `<`.
export const asData = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const AMP = 38;
const LT = 60;
const GT = 62;

// What one UTF-16 unit of the text weighs once `asData` escapes it.
const escapedWeight = (code: number) =>
  code === AMP ? 5 : code === LT || code === GT ? 4 : 1;

// The length of `asData(s)`, counted without building it: a size checked against a ceiling should not
// cost a copy of the text it is about to refuse.
export function escapedLength(s: string): number {
  let n = s.length;
  for (let i = 0; i < s.length; i++) n += escapedWeight(s.charCodeAt(i)) - 1;
  return n;
}

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

// The longest start of `s` whose escaped form fits `max`, so a budget bounds what the reviewer is
// sent, not the raw text, which escaping can make up to five times longer. A surrogate pair is kept
// or dropped whole.
export function clipData(s: string, max: number): string {
  let used = 0;
  let i = 0;
  while (i < s.length) {
    const w = escapedWeight(s.charCodeAt(i));
    if (used + w > max) break;
    used += w;
    i++;
  }
  return i > 0 && i < s.length && isHigh(s.charCodeAt(i - 1))
    ? s.slice(0, i - 1)
    : s.slice(0, i);
}

// The mirror of `clipData`, keeping the end of `s`.
export function clipDataEnd(s: string, max: number): string {
  let used = 0;
  let i = s.length;
  while (i > 0) {
    const w = escapedWeight(s.charCodeAt(i - 1));
    if (used + w > max) break;
    used += w;
    i--;
  }
  return i > 0 && i < s.length && isLow(s.charCodeAt(i))
    ? s.slice(i + 1)
    : s.slice(i);
}

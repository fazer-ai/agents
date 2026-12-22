// The code the channel put at the head of its error sentence, bare or as a hash in parentheses. A code
// has at most seven digits, and a bare one is not followed by more digits past a separator: that is
// how a phone number starts.
export function channelErrorCode(externalError: string): string | null {
  const m = externalError.match(
    /^\s*(?:\(#(\d{1,7})\)|(\d{1,7})\b(?![\s().+-]*\d))/,
  );
  return m?.[1] ?? m?.[2] ?? null;
}

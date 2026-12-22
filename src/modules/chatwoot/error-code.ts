// The code the channel put at the head of its error sentence, bare or as a hash in parentheses.
export function channelErrorCode(externalError: string): string | null {
  const m = externalError.match(/^\s*(?:\(#(\d+)\)|(\d+)\b)/);
  return m?.[1] ?? m?.[2] ?? null;
}

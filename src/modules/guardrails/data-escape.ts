// Data inside a block has its angle brackets escaped, so no text it carries can open or close a tag,
// however nested. Removing known tags instead leaves a tag behind once an inner one is cut out. The
// ampersand goes first, so a literal `&lt;` stays distinguishable from an escaped `<`.
export const asData = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Data inside a block has its angle brackets escaped, so no text it carries can open or close a tag,
// however nested. Removing known tags instead leaves a tag behind once an inner one is cut out.
export const asData = (s: string) =>
  s.replace(/</g, "&lt;").replace(/>/g, "&gt;");

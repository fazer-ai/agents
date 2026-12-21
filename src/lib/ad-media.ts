// Where Meta serves the thumbnail of a Click-to-WhatsApp ad or post: the Facebook, Instagram and
// WhatsApp CDNs. The console shows it straight from there, so the page's CSP allows these sources
// for images, and the reader of a stored ad drops a thumbnail hosted anywhere else, which the
// browser would refuse to load.
const AD_THUMBNAIL_HOST_SUFFIXES = [
  ".fbcdn.net",
  ".cdninstagram.com",
  ".whatsapp.net",
];

export const AD_THUMBNAIL_SOURCES = AD_THUMBNAIL_HOST_SUFFIXES.map(
  (suffix) => `https://*${suffix}`,
);

export function isAdThumbnailUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port !== "") return false;
  return AD_THUMBNAIL_HOST_SUFFIXES.some((suffix) =>
    url.hostname.endsWith(suffix),
  );
}

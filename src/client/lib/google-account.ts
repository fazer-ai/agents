// The domain of an address, as written. Null when there is none to read.
export function emailDomain(email: string | null | undefined): string | null {
  if (!email?.includes("@")) return null;
  return email.slice(email.lastIndexOf("@") + 1) || null;
}

// Google's own mail domains are the one kind that tells a personal account: any other can be Google
// Workspace or a personal account on its own domain.
export function isPersonalGoogleDomain(domain: string | null): boolean {
  return /^(gmail|googlemail)\.com$/i.test(domain ?? "");
}

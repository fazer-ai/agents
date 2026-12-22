import { expect, test } from "bun:test";
import {
  emailDomain,
  isPersonalGoogleDomain,
} from "@/client/lib/google-account";

test.each([
  ["gmail.com", true],
  ["GoogleMail.com", true],
  ["example.com", false],
  ["gmail.com.example.com", false],
  ["mail-gmail.com", false],
  [null, false],
])("a personal account is told by Google's own domains: %s", (domain, is) => {
  expect(isPersonalGoogleDomain(domain)).toBe(is);
});

test.each([
  ["ana@example.com", "example.com"],
  ["Ana@Example.COM", "Example.COM"],
  ['"a@b"@example.com', "example.com"],
  ["ana@", null],
  ["example.com", null],
  ["", null],
  [null, null],
  [undefined, null],
])("the domain is what follows the last @: %s", (email, domain) => {
  expect(emailDomain(email)).toBe(domain);
});

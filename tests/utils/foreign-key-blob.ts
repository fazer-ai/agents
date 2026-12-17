import { createCipheriv, createHash, randomBytes } from "node:crypto";

// A blob in `encryptJson`'s AES-256-GCM layout (iv, auth tag, ciphertext) sealed under a key this
// process does not hold: what a vault entry looks like after an ENCRYPTION_KEY rotation that skipped
// it. `decryptJson` fails on it at the auth tag.
export function encryptedUnderAnotherKey(value: unknown): string {
  const key = createHash("sha256")
    .update("an-encryption-key-this-process-does-not-hold")
    .digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

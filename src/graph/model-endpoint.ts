import { isValidHttpUrl } from "@/client/lib/validation";

// Whether the endpoint a chat model would DIAL is missing or undialable. Only `openai-compatible`
// (required) and `openrouter` (optional) read `baseURL` in `createChatModel`. The model schema accepts
// `llama:8080`, and `isValidHttpUrl` accepts "" on purpose, so emptiness is judged here.
export function modelEndpointVerdict(
  provider: string,
  baseURL: string | null | undefined,
): "missing" | "invalid" | null {
  const stated = (baseURL ?? "").trim();
  if (provider === "openai-compatible") {
    if (!stated) return "missing";
    return isValidHttpUrl(stated) ? null : "invalid";
  }
  if (provider === "openrouter") {
    // Optional: no endpoint is the DEFAULT and is correct. One that was typed still has to work,
    // because `cfg.baseURL || OPENROUTER_BASE_URL` hands the typed value straight to the client.
    return stated && !isValidHttpUrl(stated) ? "invalid" : null;
  }
  return null;
}

// Whether the chat model dials the vendor's own fixed host rather than an address the operator typed:
// every provider except `openai-compatible`, and `openrouter` while no base URL is stated. A host
// fixed by the provider is known to exist, so a call to it that gets no response is the vendor being
// unreachable; an operator's address that never answers is as likely a wrong one (./model-fallback).
export function dialsVendorHost(
  provider: string,
  baseURL: string | null | undefined,
): boolean {
  if (provider === "openai-compatible") return false;
  if (provider === "openrouter") return !(baseURL ?? "").trim();
  return true;
}

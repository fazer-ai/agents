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

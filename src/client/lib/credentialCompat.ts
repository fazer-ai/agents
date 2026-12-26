// Per-context credential compatibility: given a model/STT/TTS provider or an integration
// catalogType, which secret-type ids are "compatible" (shown first in the CredentialPicker; the
// rest live behind "show all"). An empty result means "no specific filter" — every credential is
// equally compatible (custom HTTP tools, MCP, unknown providers). Mirrors the provider lists in
// AgentEditorPage and the secret-type services in src/modules/vault/secret-types.ts.

const MODEL_PROVIDER_TYPE: Record<string, string> = {
  openai: "openai",
  "openai-compatible": "openai_compatible",
  anthropic: "anthropic",
  google: "gemini",
  deepseek: "deepseek",
  openrouter: "openrouter",
};

const STT_PROVIDER_TYPE: Record<string, string> = {
  openai: "openai",
  "openai-compatible": "openai_compatible",
  gemini: "gemini",
  elevenlabs: "elevenlabs",
  openrouter: "openrouter",
};

const TTS_PROVIDER_TYPE: Record<string, string> = {
  openai: "openai",
  elevenlabs: "elevenlabs",
  openrouter: "openrouter",
};

const VISION_PROVIDER_TYPE: Record<string, string> = {
  openai: "openai",
  "openai-compatible": "openai_compatible",
  gemini: "gemini",
  anthropic: "anthropic",
  openrouter: "openrouter",
};

// The decisions engine's classification APIs (src/modules/decisions/config.ts): the provider's own
// kind first (the inline "New credential" creates it) and a generic key, which the server takes as
// an API key all the same (`credentialServes`), so an agent set up before TypeSafe had a kind keeps
// its entry. Never everything, or tracing keys and OAuth blobs that cannot serve would be offered.
const DECISIONS_PROVIDER_TYPES: Record<string, string[]> = {
  openai: ["openai", "generic"],
  typesafe: ["typesafe", "generic"],
};

const CATALOG_TYPE_TYPE: Record<string, string> = {
  ASAAS: "asaas",
  GOOGLE_CALENDAR: "google_oauth",
  GOOGLE_CALENDAR_MCP: "google_oauth",
  GOOGLE_DRIVE: "google_oauth",
  GOOGLE_SHEETS: "google_oauth",
  RESEND: "resend",
};

function single(map: Record<string, string>, key: string): string[] {
  const v = map[key];
  return v ? [v] : [];
}

// A chat model's key: the provider's own kind first (what "create" makes) and a generic key, which
// the server and the health check take as an API key all the same (`credentialServes`).
function modelKinds(provider: string): string[] {
  const own = single(MODEL_PROVIDER_TYPE, provider);
  return own.length > 0 ? [...own, "generic"] : own;
}

export const credentialCompat = {
  model: modelKinds,
  stt: (provider: string) => single(STT_PROVIDER_TYPE, provider),
  tts: (provider: string) => single(TTS_PROVIDER_TYPE, provider),
  vision: (provider: string) => single(VISION_PROVIDER_TYPE, provider),
  decisions: (provider: string) => [
    ...(DECISIONS_PROVIDER_TYPES[provider] ?? ["generic"]),
  ],
  catalog: (catalogType: string) => single(CATALOG_TYPE_TYPE, catalogType),
};

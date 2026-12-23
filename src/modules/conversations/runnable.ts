import logger from "@/api/lib/logger";
import { createChatModel } from "@/graph/models";
import { loadAgentConfig } from "@/graph/prepare";
import { AppError } from "@/lib/errors";
import type { ScopedDb } from "@/lib/tenancy";

// Whether the agent has a config that actually builds, asked with the runtime's own loader
// (`skipExperiment`, so the probe enrols the thread in no experiment): the reason it cannot run, or null.
// A 4xx `AppError` or the loader's `null` refuses; anything else (a credential that fails to decrypt) is
// rethrown, not read as a blip.
export async function whyNotRunnable(
  db: ScopedDb,
  where: {
    tenantId: bigint;
    instanceId: bigint;
    conversationId: number;
    agentId: bigint;
    threadId: string;
  },
): Promise<string | null> {
  const cfg = await loadAgentConfig(db, where, { skipExperiment: true }).catch(
    (err) => {
      if (err instanceof AppError && err.statusCode < 500) return null;
      throw err;
    },
  );
  if (cfg === null) return "config did not load";
  // A key where the provider needs one, which the constructor does not check for every provider (the
  // `ChatOpenAI`-based ones accept `apiKey: ""` and fail on the first request). The rule is
  // `config-health.ts`'s (all but `openai-compatible`), asked of the RESOLVED key.
  if (cfg.mc.provider !== "openai-compatible" && cfg.apiKey.trim() === "")
    return "the provider needs a key and the agent has none";
  // Any throw from this side-effect-free constructor is deterministic, so it refuses.
  try {
    createChatModel({
      provider: cfg.mc.provider,
      model: cfg.mc.model,
      apiKey: cfg.apiKey,
      baseURL: cfg.credentialBaseUrl ?? cfg.mc.baseURL ?? undefined,
      temperature: cfg.mc.temperature,
    });
  } catch (err) {
    logger.warn(
      { err },
      "conversations: the responder's model could not be built before the hand-back",
    );
    return "the model could not be built";
  }
  return null;
}

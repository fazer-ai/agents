import { readFollowUpModelConfig } from "@/modules/followups/model-settings";

// The follow-up turns' model block (both ladders), stored settings → form state → stored settings,
// the same pair as the choice judge's (./choiceCheckFormState). The block is written whole.

export interface FollowUpModelState {
  provider: string;
  model: string;
  credentialRef: string;
  baseURL: string;
}

export function followUpModelToForm(settings: unknown): FollowUpModelState {
  const r = readFollowUpModelConfig(settings);
  return {
    provider: r.provider ?? "",
    model: r.model ?? "",
    credentialRef: r.credentialRef ?? "",
    baseURL: r.baseURL ?? "",
  };
}

export function followUpModelToStored(form: FollowUpModelState): {
  provider: string | null;
  model: string | null;
  credentialRef: string | null;
  baseURL: string | null;
} {
  return {
    provider: form.provider || null,
    model: form.model || null,
    credentialRef: form.credentialRef || null,
    baseURL: form.baseURL || null,
  };
}

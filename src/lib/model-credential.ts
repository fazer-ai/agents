import { AppError } from "@/lib/errors";

// The agent is on and answers here, and the credential of its model does not resolve: deleted, still
// pending, unreadable, or of a kind that is no API key. Nothing but a person changes that, so no retry is
// spent on it. The message is what the team's note and the console quote, and a failed job keeps only it.
const MESSAGE =
  "a credencial do modelo deste agente não está disponível: foi apagada, ainda não foi preenchida ou não serve como chave de API";

export class ModelCredentialUnavailableError extends AppError {
  constructor() {
    super(MESSAGE, 400, "errors.returnAgentNotRunnable");
    this.name = "ModelCredentialUnavailableError";
  }
}

// Asked of the error, of what wraps it, or of the text a dead job left.
export function isModelCredentialUnavailable(failure: unknown): boolean {
  let e: unknown = failure;
  for (let depth = 0; e instanceof Error && depth < 5; depth++) {
    if (e instanceof ModelCredentialUnavailableError) return true;
    e = e.cause;
  }
  return failure === MESSAGE;
}

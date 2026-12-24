import {
  getLocaleFromHeader,
  type Locale,
  translateWithLocale,
} from "@/api/lib/i18n";
import { REJECTED_TENANT_SELECTOR_HEADER } from "@/lib/console-params";
import {
  ActiveTenantNotFoundError,
  type AppError,
  type FileProblem,
  TenantSelectorRefusedError,
  type TranslatedParam,
} from "@/lib/errors";

// The phrases every refusal may compose with, registered for the i18n extractor here.
// translate('errors.listAnd', '{{first}} and {{last}}')
// translate('errors.listOr', '{{first}} or {{last}}')
// translate('errors.reasonList', '{{first}}; {{rest}}')

// What a refusal ANSWERS: the sentence, localized for whoever reads it, and `field`, the server's own
// name for the one input it is about, identical in every language so a client never parses prose
// per locale (docs/ui.md, the refusal shape). ONE field: `assertSettingsTextSizes` refuses on the
// FIRST oversized change and every other site knows exactly one. A refusal names a field only when
// the operator can fix exactly that input (`requireDbId` refuses a URL segment, so it does not;
// tests/api/lib/refusal-callsites.test.ts holds the sweep). MCP write refusals carry none: their
// reader is a model, with no input to attach it to. `field` is ABSENT, never null, when nothing is
// named, so the many refusals about no input keep their body and "nothing here" has one spelling.
export interface RefusalBody {
  error: string;
  field?: string;
  // The playground turn the refusal ended, for the console's link to its log lines.
  turnId?: string;
  // The first problems of a refused file, and how many it has in all.
  problems?: RefusalProblem[];
  problemCount?: number;
  // The revision of the data the refusal describes, sent back to accept it.
  revision?: number;
  // The agents the refusal names, whose ids go back to accept it.
  agents?: { id: string; name: string }[];
}

export interface RefusalProblem {
  line: number;
  // The header of the file, or null when the problem is the whole line.
  column: string | null;
  reason: string;
}

// A phrase in `locale`, its own phrase params first: a reason that names where it failed (`block "b1"`)
// is one phrase quoting another, and both read in the caller's language.
function translatedPhrase(locale: Locale, p: TranslatedParam): string {
  const params = p.params
    ? Object.fromEntries(
        Object.entries(p.params).map(([name, v]) => [
          name,
          typeof v === "object" ? translatedPhrase(locale, v) : v,
        ]),
      )
    : undefined;
  return translateWithLocale(locale, p.key, p.message, params);
}

// Each problem of a file, with its reason in the caller's language.
export function problemsIn(
  acceptLanguage: string | null,
  problems: FileProblem[],
): RefusalProblem[] {
  const locale = getLocaleFromHeader(acceptLanguage);
  return problems.map(({ line, column, problem }) => ({
    line,
    column,
    reason: translatedPhrase(locale, problem),
  }));
}

export function refusalBody(
  error: AppError,
  acceptLanguage: string | null,
): RefusalBody {
  const locale = getLocaleFromHeader(acceptLanguage);
  const params = error.translatedParams
    ? {
        ...error.translationParams,
        ...Object.fromEntries(
          Object.entries(error.translatedParams).map(([name, p]) => [
            name,
            translatedPhrase(locale, p),
          ]),
        ),
      }
    : error.translationParams;
  const message = error.translationKey
    ? translateWithLocale(locale, error.translationKey, error.message, params)
    : error.message;
  // A blank name is not a name: it would put the key on the wire for a client to match against
  // nothing, which is worse than the honest silence of not naming a field at all.
  const field = error.field?.trim();
  return {
    error: message,
    ...(field ? { field } : {}),
    ...(error.turnId ? { turnId: error.turnId } : {}),
    ...(error.fileProblems
      ? {
          problems: problemsIn(acceptLanguage, error.fileProblems.told),
          problemCount: error.fileProblems.count,
        }
      : {}),
    ...(error.revision === undefined ? {} : { revision: error.revision }),
    ...(error.agents ? { agents: error.agents } : {}),
  };
}

// The other half of what a refusal answers, and the reason it is a separate function: the body is
// what the OPERATOR reads and this is what the CLIENT acts on before anything reads the body at all.
// Empty for every refusal but the two that refuse a tenant selector, so `Response.json` keeps setting
// its own content type.
export function refusalHeaders(error: AppError): Record<string, string> {
  return error instanceof ActiveTenantNotFoundError ||
    error instanceof TenantSelectorRefusedError
    ? { [REJECTED_TENANT_SELECTOR_HEADER]: error.rejectedTenantId }
    : {};
}

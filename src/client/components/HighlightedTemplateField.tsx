import { forwardRef, type ReactNode, type Ref, useRef } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/client/lib/utils";
import {
  CONDITION_ATTRIBUTE_ROOTS,
  CONDITION_VARS,
  type ConditionTagSpan,
} from "@/graph/prompt-conditions";
import { mergeDescribedBy, useFormField } from "./FormFieldContext";

// Generic template field with inline {{token}} highlighting, via the classic transparent-control-
// over-colored-backdrop overlay: the editable control (on top) owns caret/selection with transparent
// text; the backdrop (behind) shows the same text with the tokens colored; scroll is mirrored so the
// layers stay aligned. The token pattern and the "is this a known token?" predicate are injected, so
// the same component serves the prompt editor (lowercase prompt vars) and the HTTP tool editor
// (AI fields + context vars + {{secret}}). Renders a <textarea> when `multiline`, else an <input>.

// Splits text into plain runs and highlighted {{token}} spans (known → accent, unknown → warning
// with a wavy underline so typos stand out). Returns React nodes (never innerHTML) — the content is
// operator-controlled, so building elements keeps it XSS-safe by construction.
function renderTokens(
  text: string,
  patternSource: string | undefined,
  isKnown: ((name: string) => boolean) | undefined,
  key: { n: number },
): ReactNode[] {
  if (!patternSource || !isKnown) return text ? [text] : [];
  const re = new RegExp(patternSource, "g");
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) out.push(text.slice(last, idx));
    const known = isKnown(m[1] ?? "");
    out.push(
      <span
        key={key.n++}
        className={cn(
          known ? "text-accent" : "text-warning underline decoration-wavy",
        )}
      >
        {m[0]}
      </span>,
    );
    last = idx + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const CONDITION_KEYWORDS = new Set([
  "if",
  "elsif",
  "else",
  "endif",
  "unless",
  "endunless",
  "and",
  "or",
  "contains",
]);
const CONDITION_PART =
  /("[^"]*"?|'[^']*'?)|([A-Za-z_][\w.]*)|(\s+)|([^\sA-Za-z_"']+)/g;

// What a word inside a tag is: a keyword of the block, a name a condition reads, or neither (a typo
// stays in the tag's own color; whether it is an error is the checker's call, drawn on the tag).
function conditionWordKind(word: string): "keyword" | "name" | null {
  if (CONDITION_KEYWORDS.has(word)) return "keyword";
  const [root = "", ...rest] = word.split(".");
  if (rest.length === 0) {
    return (CONDITION_VARS as readonly string[]).includes(root) ? "name" : null;
  }
  return root in CONDITION_ATTRIBUTE_ROOTS && rest.length === 1 && rest[0]
    ? "name"
    : null;
}

const PART_CLASS = {
  keyword: "text-purple",
  name: "text-success",
  string: "text-text-muted",
} as const;

// One `{% %}` tag: the delimiters and anything unclassified in the tag's own violet, keywords in full
// violet, names and quoted text set apart. Only color and an underline change, never weight or size:
// the backdrop has to keep every glyph where the transparent control above draws its caret.
function renderConditionTag(
  tag: string,
  faulty: boolean,
  key: { n: number },
): ReactNode {
  const parts: ReactNode[] = [];
  const open = /^\{%-?/.exec(tag)?.[0] ?? "";
  const close = /-?%\}$/.exec(tag)?.[0] ?? "";
  const inner = tag.slice(open.length, tag.length - close.length);
  parts.push(open);
  for (const m of inner.matchAll(CONDITION_PART)) {
    const kind = m[1] ? "string" : m[2] ? conditionWordKind(m[2]) : null;
    parts.push(
      kind ? (
        <span key={key.n++} data-part={kind} className={PART_CLASS[kind]}>
          {m[0]}
        </span>
      ) : (
        m[0]
      ),
    );
  }
  if (close) parts.push(close);
  return (
    <span
      key={key.n++}
      data-condition-tag=""
      data-faulty={faulty ? "" : undefined}
      className={cn(
        "bg-purple-soft text-purple/75 rounded-sm",
        faulty && "decoration-error underline decoration-wavy",
      )}
    >
      {parts}
    </span>
  );
}

function renderHighlighted(
  text: string,
  patternSource: string | undefined,
  isKnown: ((name: string) => boolean) | undefined,
  conditionTags: readonly ConditionTagSpan[] | undefined,
): ReactNode[] {
  const key = { n: 0 };
  const out: ReactNode[] = [];
  let last = 0;
  // Tags first: a `{{` inside a condition is not a variable, and the spans never overlap.
  const spans = [...(conditionTags ?? [])].sort((a, b) => a.start - b.start);
  for (const span of spans) {
    if (span.start < last || span.end > text.length) continue;
    out.push(
      ...renderTokens(
        text.slice(last, span.start),
        patternSource,
        isKnown,
        key,
      ),
    );
    out.push(
      renderConditionTag(text.slice(span.start, span.end), span.faulty, key),
    );
    last = span.end;
  }
  out.push(...renderTokens(text.slice(last), patternSource, isKnown, key));
  // A trailing newline renders an empty last line in the control but collapses in the backdrop div;
  // a trailing space keeps the two heights (and scroll) in sync.
  if (text.endsWith("\n")) out.push(" ");
  return out;
}

// Below this fraction of the cap the counter is noise, so the operator gets warning before the wall
// rather than at it. Same number `Textarea` uses, for the same affordance.
const COUNTER_FROM = 0.8;

// Box model shared by both layers, matching <Input>/<Textarea>; font size and leading come from
// `textClassName` on BOTH layers so the glyphs line up. `block` is load-bearing: an inline-block
// control adds a baseline descender gap, so the wrapper grows taller than the control and the
// absolute backdrop shows below the border as a thin band.
const FIELD_BASE =
  "block w-full rounded-md border bg-bg-tertiary py-1.5 transition-colors focus:border-border-focus focus:outline-none focus:ring-2 focus:ring-accent-soft";

export const HighlightedTemplateField = forwardRef<
  HTMLInputElement | HTMLTextAreaElement,
  {
    value: string;
    onChange: (value: string) => void;
    // Omitted: no {{token}} highlighting (a field whose placeholders the editor does not list).
    isKnownToken?: (name: string) => boolean;
    patternSource?: string;
    // The field's `{% %}` tags, from `diagnoseConditionalText`, each painted as a tag and the one the
    // checker blames underlined. Omitted on a field that takes no conditions, where `{%` is text.
    conditionTags?: readonly ConditionTagSpan[];
    multiline?: boolean;
    rows?: number;
    placeholder?: string;
    invalid?: boolean;
    // Multiline only: grow to fill a flex-column parent (textarea becomes h-full, non-resizable)
    // instead of the fixed `rows` height — used by the prompt editor's expand-to-modal view.
    fill?: boolean;
    // Applied to the wrapper (e.g. "flex-1" so a single-line field fills a flex row).
    className?: string;
    // Applied to BOTH layers; controls font-family/size/leading. Defaults to "text-sm".
    textClassName?: string;
    // DECLARES the cap, the way `Textarea` does and for the same reason: a field whose reader clamps
    // silently must say so on screen, or the operator pastes a long value, sees it whole, and the
    // customer reads a truncated one. Pass it only where the stored value is clamped or refused at
    // the same number. Below `COUNTER_FROM` of it the counter stays hidden, so an ordinary value
    // looks like any other field.
    maxLength?: number;
    // Fired on every caret/selection change, so a caller whose affordances depend on what is
    // selected can re-render. The signature field's variable chips use it: a chip that does not fit
    // in the remaining room DOES fit when it replaces a selection.
    onSelect?: () => void;
    "aria-label"?: string;
    // Merged after the surrounding FormField's own message: a caller's problem line goes here, since
    // the backdrop that underlines the tag is hidden from assistive tech.
    "aria-describedby"?: string;
  }
>(
  (
    {
      value,
      onChange,
      isKnownToken,
      patternSource,
      multiline = false,
      rows = 6,
      placeholder,
      invalid = false,
      fill = false,
      className,
      textClassName = "text-sm",
      maxLength,
      onSelect,
      "aria-label": ariaLabel,
      "aria-describedby": ariaDescribedBy,
      conditionTags,
    },
    ref,
  ) => {
    const { t } = useTranslation();
    // Inside a FormField the control carries the field's id, title and message, as Input/Textarea
    // do, so swapping one of them for this field keeps the label. An explicit `aria-label` keeps
    // naming the control, as it did before the field read the context.
    const field = useFormField();
    const a11y = {
      id: field.controlId,
      "aria-label": ariaLabel,
      "aria-labelledby": ariaLabel ? undefined : field.labelledById,
      "aria-describedby": mergeDescribedBy(
        field.describedById,
        ariaDescribedBy,
      ),
      "aria-invalid": invalid || field.invalid || undefined,
      required: field.required,
    };
    const isInvalid = invalid || !!field.invalid;
    const backdropRef = useRef<HTMLDivElement>(null);
    const pad = "px-2.5";
    // The backdrop wraps like the textarea (multiline) or stays a single non-wrapping line that
    // scrolls horizontally with the input (single-line).
    const wrapCls = multiline
      ? "whitespace-pre-wrap break-words"
      : "whitespace-pre";
    const mirror = (el: HTMLElement) => {
      const b = backdropRef.current;
      if (!b) return;
      b.scrollTop = el.scrollTop;
      b.scrollLeft = el.scrollLeft;
    };
    // Both layers reserve the scrollbar's gutter so their content boxes stay the same width. The
    // textarea is a scroll container whose bar eats its content box while the `overflow: hidden`
    // backdrop keeps the full width, so without it the layers wrap at different columns and the caret
    // drifts from the glyph the operator sees. The SCROLLBAR decides, not the OS (a macOS "always show"
    // setting reserves 15px, an overlay scrollbar reserves 0 and the gutter costs nothing). Multiline
    // only: the single-line control shows no scrollbar.
    const gutter = multiline ? "[scrollbar-gutter:stable]" : "";
    const sharedText = cn(FIELD_BASE, pad, textClassName, wrapCls, gutter);
    // Raw length, the same thing the browser enforces `maxLength` against and the same thing the
    // reader clamps. `maxLength` stops new typing at the wall; what it cannot show is a value
    // ALREADY past it — pasted before the cap existed, imported, or written through the API — which
    // is exactly the case where the text looks whole here and reaches the customer cut short.
    const over = maxLength !== undefined && value.length > maxLength;
    const showCount =
      maxLength !== undefined && value.length >= maxLength * COUNTER_FROM;
    return (
      // NOTE: TWO WRAPPERS, and the inner one is load-bearing. The backdrop is `absolute inset-0` over its
      // positioned parent, so anything else inside that parent (the counter) grows it past the control,
      // spilling text below the field and giving the layers different scroll offsets, which drifts the
      // caret. The counter and the over-limit line therefore sit OUTSIDE the positioned box.
      <div
        className={cn(
          "min-w-0",
          fill && "flex min-h-0 flex-1 flex-col",
          className,
        )}
      >
        <div className={cn("relative min-w-0", fill && "min-h-0 flex-1")}>
          <div
            ref={backdropRef}
            aria-hidden="true"
            // Named for the iOS font override in index.css, which has to size this layer like the
            // field above it or the two wrap apart.
            data-field-backdrop=""
            className={cn(
              sharedText,
              "text-text-primary pointer-events-none absolute inset-0 overflow-hidden border-transparent",
            )}
          >
            {renderHighlighted(
              value,
              patternSource,
              isKnownToken,
              conditionTags,
            )}
          </div>
          {multiline ? (
            <textarea
              ref={ref as Ref<HTMLTextAreaElement>}
              rows={rows}
              value={value}
              onChange={(e) => onChange(e.target.value)}
              onScroll={(e) => mirror(e.currentTarget)}
              onSelect={onSelect}
              spellCheck={false}
              placeholder={placeholder}
              {...a11y}
              maxLength={maxLength}
              className={cn(
                sharedText,
                "placeholder-text-placeholder caret-text-primary relative bg-transparent text-transparent",
                fill ? "h-full resize-none" : "resize-y",
                isInvalid ? "border-error" : "border-border-hover",
              )}
            />
          ) : (
            <input
              ref={ref as Ref<HTMLInputElement>}
              value={value}
              onChange={(e) => onChange(e.target.value)}
              onScroll={(e) => mirror(e.currentTarget)}
              onSelect={onSelect}
              spellCheck={false}
              placeholder={placeholder}
              {...a11y}
              maxLength={maxLength}
              className={cn(
                sharedText,
                "placeholder-text-placeholder caret-text-primary relative bg-transparent text-transparent",
                isInvalid ? "border-error" : "border-border-hover",
              )}
            />
          )}
        </div>
        {showCount && (
          <span
            className={cn(
              "mt-1 block text-right text-xs",
              over ? "text-error" : "text-text-muted",
            )}
          >
            {`${value.length}/${maxLength}`}
          </span>
        )}
        {over && (
          <span className="text-error mt-1 block text-xs">
            {t(
              "common.charOverLimit",
              "{{over}} characters over the limit. The agent only receives the first {{max}}; shorten it to save a change to this field.",
              { over: value.length - (maxLength ?? 0), max: maxLength },
            )}
          </span>
        )}
      </div>
    );
  },
);

HighlightedTemplateField.displayName = "HighlightedTemplateField";

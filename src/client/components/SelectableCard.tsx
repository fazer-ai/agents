import type { LucideIcon } from "lucide-react";
import { Check } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/client/lib/utils";

interface SelectableCardProps {
  selected: boolean;
  onToggle: () => void;
  title: ReactNode;
  description?: ReactNode;
  icon?: LucideIcon;
  // Top-right slot — e.g. a kind <Badge> or a "Disabled" tag.
  badge?: ReactNode;
  // A short measurement beside the title (the tokens a tool adds to every call), kept apart from the
  // badge so a card can carry both.
  meta?: ReactNode;
  disabled?: boolean;
  className?: string;
  // An anchor a link can land on; the card is then the control the focus goes to.
  id?: string;
  // A body under the title, inside the card's border but OUTSIDE its button: a field there is a
  // control of its own (a button may not hold one), and a click in it never toggles the card.
  children?: ReactNode;
}

// A toggleable selection card (icon + title + description + badge), used across the agent editor
// for picking tools/integrations/knowledge bases. Selected = accent border + tint + a check. It is
// a real checkbox (role="checkbox" + aria-checked) so keyboard/AT users get the toggle semantics.
export function SelectableCard({
  selected,
  onToggle,
  title,
  description,
  icon: Icon,
  badge,
  meta,
  disabled,
  className,
  id,
  children,
}: SelectableCardProps) {
  const frame = selected
    ? "border-accent bg-accent-soft"
    : "border-border bg-bg-secondary hover:bg-bg-hover";
  const button = (
    // biome-ignore lint/a11y/useSemanticElements: a styled selection card needs a button with the checkbox role, not a bare <input>.
    <button
      type="button"
      role="checkbox"
      id={id}
      data-focus-control={id ? "" : undefined}
      aria-checked={selected}
      disabled={disabled}
      onClick={onToggle}
      className={
        children
          ? "group flex w-full items-start gap-3 rounded-lg p-3 text-left disabled:opacity-50"
          : cn(
              "group flex w-full items-start gap-3 rounded-lg border p-3 text-left transition-colors disabled:opacity-50",
              frame,
              className,
            )
      }
    >
      {Icon && (
        <span
          className={cn(
            "mt-0.5 shrink-0",
            selected ? "text-accent" : "text-text-muted",
          )}
        >
          <Icon className="h-5 w-5" aria-hidden="true" />
        </span>
      )}
      {/* `data-selectable-content` lets a wrapper that overlays a control on the card (EditableCard's
          pencil) reserve room for it without reaching into this layout. The title wraps rather than
          truncates, and the badge drops to its own line when the two do not fit side by side, so a
          long tool name never cuts the title down to a few letters. */}
      <span
        data-selectable-content
        className="flex min-w-0 flex-1 flex-col gap-0.5"
      >
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-text-primary min-w-0 text-sm font-medium break-words">
            {title}
          </span>
          {badge && <span className="max-w-full min-w-0">{badge}</span>}
          {meta}
        </span>
        {description && (
          <span className="text-text-muted text-xs">{description}</span>
        )}
      </span>
      <span
        className={cn(
          "mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border transition-colors",
          selected
            ? "border-accent-solid bg-accent-solid text-accent-foreground"
            : "border-border group-hover:border-text-muted text-transparent",
        )}
        aria-hidden="true"
      >
        <Check className="h-3.5 w-3.5" />
      </span>
    </button>
  );
  if (!children) return button;
  return (
    <div
      className={cn("rounded-lg border transition-colors", frame, className)}
    >
      {button}
      <div
        data-selectable-body
        className={cn("pr-3 pb-3", Icon ? "pl-11" : "pl-3")}
      >
        {children}
      </div>
    </div>
  );
}

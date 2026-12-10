import { BookOpen } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useProductLinks } from "@/client/contexts/BrandingContext";
import { docsUrl } from "@/client/lib/docs";
import { cn } from "@/client/lib/utils";

// A short text link to the docs.fazer.ai page for the task on screen, in the console's language and
// in a new tab. It never competes with the screen's own action, and it follows the white-label switch
// like the footer's Documentation entry.
export function DocsLink({
  path,
  children,
  className,
  compact = false,
  iconOnly = false,
}: {
  path: string;
  children: ReactNode;
  className?: string;
  // Inside a line of small print (the sidebar's version line): its size and color, no icon.
  compact?: boolean;
  // Where only a symbol fits (the collapsed sidebar): the icon, with the text for screen readers.
  iconOnly?: boolean;
}) {
  const { i18n } = useTranslation();
  const show = useProductLinks();
  if (!show) return null;
  return (
    <a
      href={docsUrl(path, i18n.language)}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        "inline-flex items-center gap-1.5 hover:underline",
        compact ? "text-text-muted" : "text-accent text-xs",
        className,
      )}
    >
      {!compact && (
        <BookOpen className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      )}
      {iconOnly ? <span className="sr-only">{children}</span> : children}
    </a>
  );
}

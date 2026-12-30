import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, useToast } from "@/client/components";

const COPIED_MS = 2000;

interface McpCopyButtonProps {
  value: string;
  // The words in place of "Copy", for the button that stands on its own and not beside the value.
  text?: string;
  // The accessible name, for a "Copy" whose value the name has to tell.
  label?: string;
  variant?: "primary" | "secondary";
  // Whether the browser took the copy, for a value the screen has to show when it did not.
  onResult?: (copied: boolean) => void;
}

// Copies a value and says so for a moment. A caller whose value changes passes a `key`, so "Copied"
// never speaks of a value that was not copied.
export function McpCopyButton({
  value,
  text,
  label,
  variant = "secondary",
  onResult,
}: McpCopyButtonProps) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      // NOTE: the browser refuses the clipboard on a page served over plain HTTP.
      showToast(
        t("mcp.my.copyFailed", "Could not copy to the clipboard"),
        "error",
      );
      onResult?.(false);
      return;
    }
    setCopied(true);
    onResult?.(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  };

  return (
    <Button
      size={variant === "primary" ? "md" : "sm"}
      variant={variant}
      onClick={copy}
      aria-label={copied ? undefined : label}
    >
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      {copied
        ? t("common.copied", "Copied")
        : (text ?? t("common.copy", "Copy"))}
    </Button>
  );
}

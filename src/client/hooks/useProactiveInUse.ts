import { useRef, useState } from "react";
import { type ModalController, useOnModalOpen } from "@/client/components";
import { api } from "@/client/lib/api";

// Whether this workspace has any proactive message, read each time `modal` opens. False until the answer
// arrives and when it cannot be read: a piece of a feature nobody set up stays hidden (docs/ui.md,
// "A piece of an optional feature shows where the feature is in use").
export function useProactiveInUse(
  modal: Pick<ModalController<unknown>, "isOpen">,
): boolean {
  const [inUse, setInUse] = useState(false);
  const openingRef = useRef<object | null>(null);
  useOnModalOpen(modal, () => {
    const opening = {};
    openingRef.current = opening;
    setInUse(false);
    void (async () => {
      try {
        const { data } = await api.api.v1["proactive-messages"]["in-use"].get();
        if (openingRef.current === opening) setInUse(data?.inUse === true);
      } catch {
        // Hidden is the answer to an unknown.
      }
    })();
    return () => {
      openingRef.current = null;
    };
  });
  return inUse;
}

import { useRef } from "react";

// A key that changes each time the modal opens, for the form inside it. A modal keeps its form while
// it animates out, so one opened again in that moment would carry the last form's edits to another
// target.
export function useOpeningKey(payload: object | undefined): number {
  const opening = useRef({ payload, key: 0 });
  if (opening.current.payload !== payload) {
    opening.current = { payload, key: opening.current.key + 1 };
  }
  return opening.current.key;
}

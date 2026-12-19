import { useSyncExternalStore } from "react";

const compact = window.matchMedia("(max-width: 1023px)");
function subscribe(update: () => void) {
  compact.addEventListener("change", update);
  return () => compact.removeEventListener("change", update);
}

export function useCompact() {
  return useSyncExternalStore(subscribe, () => compact.matches);
}

import { useEffect, useState } from "react";

const listeners = new Set<() => void>();

export function navigate(to: string, opts: { replace?: boolean } = {}) {
  if (opts.replace) window.history.replaceState(null, "", to);
  else window.history.pushState(null, "", to);
  listeners.forEach((l) => l());
  window.scrollTo(0, 0);
}

const here = () => window.location.pathname + window.location.search;

/** The current path and query string, updated on navigate() and back/forward. */
export function usePath(): string {
  const [path, setPath] = useState(here);
  useEffect(() => {
    const update = () => setPath(here());
    listeners.add(update);
    window.addEventListener("popstate", update);
    return () => {
      listeners.delete(update);
      window.removeEventListener("popstate", update);
    };
  }, []);
  return path;
}

/** Reads a one-time query flag such as ?google=connected. */
export function peekFlag(name: string): string | null {
  return new URL(window.location.href).searchParams.get(name);
}

/** Removes a query flag from the address bar without adding a history entry. */
export function clearFlag(name: string): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has(name)) return;
  url.searchParams.delete(name);
  window.history.replaceState(null, "", url.pathname + url.search + url.hash);
}

"use client";

import { usePathname } from "next/navigation";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

export function useCurrentPage() {
  const pathname = usePathname();
  const [visit, setVisit] = useState({ pathname });
  if (visit.pathname !== pathname) setVisit({ pathname });

  const activePage = useRef<{ visit: typeof visit } | null>(null);

  useLayoutEffect(() => {
    activePage.current = { visit };
    return () => {
      activePage.current = null;
    };
  }, [visit]);

  // A request keeps its original page lifetime even if this URL is visited again.
  return useCallback(function captureCurrentPage() {
    const origin = activePage.current;
    return () => origin?.visit === visit && activePage.current === origin;
  }, [visit]);
}

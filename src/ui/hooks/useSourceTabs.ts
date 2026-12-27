import { useEffect, useMemo, useState } from "react";
import type { SourceId } from "../../library/types";
import type { SourceFilter } from "../components/SourceTabs";

const SOURCE_ORDER: SourceId[] = ["youtube", "soundcloud", "spotify", "link", "local"];

/** Counts describe the full collection. Preserve its ordering within each tab. */
export function useSourceTabs<T>(items: T[], sourceOf: (item: T) => SourceId) {
  const [filter, setFilter] = useState<SourceFilter>("all");
  const { tabs, presentSources, tabCount } = useMemo(() => {
    const counts = new Map<SourceId, number>();
    for (const item of items) {
      const source = sourceOf(item);
      counts.set(source, (counts.get(source) ?? 0) + 1);
    }
    const presentSources = SOURCE_ORDER.filter(source => counts.has(source));
    const tabs: SourceFilter[] = ["all", ...presentSources];
    const tabCount = (tab: SourceFilter) => tab === "all" ? items.length : counts.get(tab) ?? 0;
    return { tabs, presentSources, tabCount };
  }, [items, sourceOf]);

  useEffect(() => {
    if (!tabs.includes(filter)) setFilter("all");
  }, [tabs, filter]);

  function stepSourceTab(direction: -1 | 1) {
    const index = tabs.indexOf(filter);
    setFilter(tabs[(index + direction + tabs.length) % tabs.length]!);
  }

  const inSource = useMemo(() =>
    filter === "all" ? items : items.filter(item => sourceOf(item) === filter),
    [items, filter, sourceOf]);

  return { filter, tabs, presentSources, tabCount, stepSourceTab, inSource };
}

/** Words that mark a written-feedback section, which has no score to chart. */
const FEEDBACK_WORDS = ['comments', 'suggestions', 'feedback'];

/**
 * Radar axes from the clusters that were actually rated. Clusters that share a title
 * (e.g. the same section across several forms) become one axis. Axes are ordered by the
 * lowest cluster order seen for each title, ties by first appearance.
 */
export function clusterAxes(rated: { title: string; order: number }[]): string[] {
  const axes = new Map<string, { order: number; seen: number }>();
  rated.forEach(({ title, order }, i) => {
    const lower = title.toLowerCase();
    if (FEEDBACK_WORDS.some(w => lower.includes(w))) return;
    const prev = axes.get(title);
    if (!prev) axes.set(title, { order, seen: i });
    else if (order < prev.order) prev.order = order;
  });
  return Array.from(axes.entries())
    .sort(([, a], [, b]) => a.order - b.order || a.seen - b.seen)
    .map(([title]) => title);
}

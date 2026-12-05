/** Maps a scale answer onto 0-100. Returns null for criteria that are not scored on a scale. */
export function normalizeScore(type: string, score: number): number | null {
  if (type === 'SCALE_0_TO_4') return score * 25; // 0-4 mapped to 0-100
  if (type === 'SCALE_1_TO_5') return (score - 1) * 25; // 1-5 mapped to 0-100
  return null;
}

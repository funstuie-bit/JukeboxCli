/** Format seconds as m:ss (or h:mm:ss). */
export function formatDuration(sec?: number): string {
  if (sec === undefined || !Number.isFinite(sec)) return "";
  const total = Math.floor(sec);
  const s = (total % 60).toString().padStart(2, "0");
  const m = Math.floor(total / 60);
  if (m >= 60) {
    const h = Math.floor(m / 60);
    const mm = (m % 60).toString().padStart(2, "0");
    return `${h}:${mm}:${s}`;
  }
  return `${m}:${s}`;
}

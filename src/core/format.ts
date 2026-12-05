/** Accepts 480, "480", "ARM 480", "480m" or "480 min". */
export function parseMinutes(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const m = value.trim().match(/^(?:arm\s+)?(\d+(?:[.,]\d+)?)\s*(?:m|min|minutes?)?$/i);
  if (!m) return undefined;
  const n = Number(m[1].replace(',', '.'));
  return n > 0 ? n : undefined;
}

/** "7h 59m" or "12m", rounding up so the last minute still shows "1m". */
export function formatRemaining(ms: number): string {
  const totalMinutes = Math.max(0, Math.ceil(ms / 60_000));
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

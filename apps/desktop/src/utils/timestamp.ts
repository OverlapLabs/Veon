// UTC timestamps can omit their fractional part. Compare sub-millisecond
// digits too, since two receipts often arrive within a single millisecond.
export function later(a: string, b: string) {
  const millis = Date.parse(a) - Date.parse(b);
  if (millis) return millis > 0;
  if (Number.isNaN(millis)) return a > b;
  const fraction = (time: string) => (time.match(/\.(\d+)/)?.[1] ?? '').padEnd(9, '0');
  return fraction(a) > fraction(b);
}

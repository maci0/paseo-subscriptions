export function keyedTextRows<T>(rows: readonly T[], textKey: (row: T) => string) {
  const occurrences = new Map<string, number>();
  return rows.map((row) => {
    const text = textKey(row);
    const count = (occurrences.get(text) ?? 0) + 1;
    occurrences.set(text, count);
    return { key: `${count}:${text}`, row };
  });
}

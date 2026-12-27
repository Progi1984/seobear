export type NonEmpty<T> = [T, ...T[]];

export const isNonEmpty = <T>(list: T[]): list is NonEmpty<T> => list.length > 0;

/** Groups values by key, in order. Copying the lists instead would take minutes on large sites. */
export function groupBy<K, V>(values: Iterable<V>, keyOf: (value: V) => K): Map<K, NonEmpty<V>> {
  const groups = new Map<K, NonEmpty<V>>();
  for (const value of values) {
    const key = keyOf(value);
    const group = groups.get(key);
    if (group) group.push(value);
    else groups.set(key, [value]);
  }
  return groups;
}

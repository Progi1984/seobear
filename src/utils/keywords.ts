/** Same spelling whatever the source: case, spaces, and accents that may be separate characters. */
export const normalizeKeyword = (text: string) => text.normalize('NFC').toLowerCase().trim().replace(/\s+/g, ' ');

export const uniqueKeywords = (list: string[]) => [...new Set(list.map(normalizeKeyword).filter(Boolean))];

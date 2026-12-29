/** Reads what articles need from a YAML (---) or TOML (+++) front matter, without a full parser. */

/** Content of a quoted text at the start of a value, or undefined when there is none. */
function quoted(value: string): string | undefined {
  const long = /^("""|''')/.exec(value)?.[1];
  if (long) {
    const end = value.indexOf(long, 3);
    return end < 0 ? undefined : value.slice(3, end).trim();
  }
  if (value.startsWith("'")) return /^'((?:[^']|'')*)'/.exec(value)?.[1]?.replace(/''/g, "'");
  const text = /^"(?:[^"\\]|\\.)*"/.exec(value)?.[0];
  if (!text) return undefined;
  try {
    return JSON.parse(text) as string;
  } catch {
    return text.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
}

const withoutComment = (value: string) => value.replace(/(^|\s)#.*$/, '').trim();

/** Text of a value on one line. */
function scalar(value: string): string | undefined {
  const text = quoted(value) ?? withoutComment(value);
  return !text || (/^(~|null)$/i.test(text) && !/^["']/.test(value)) ? undefined : text;
}

/** First item of `[a, b]`. */
function firstItem(value: string): string | undefined {
  const items = value.slice(1).trimStart();
  return quoted(items) ?? scalar(items.slice(0, Math.max(0, items.search(/[,\]]/))));
}

/** Top-level texts. Lists and nested values are left out, except the first keyword. */
export function frontMatter(source: string): { fields: Record<string, string>; body: string } {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const all = text.split('\n');
  const [opening = ''] = all;
  const isToml = /^\+\+\+[ \t]*$/.test(opening);
  if (!isToml && !/^---[ \t]*$/.test(opening)) return { fields: {}, body: text };
  const end = all.findIndex((line, i) => i > 0 && (isToml ? /^\+\+\+[ \t]*$/ : /^(---|\.\.\.)[ \t]*$/).test(line));
  if (end < 0) return { fields: {}, body: text };

  const lines = all.slice(1, end);
  const fields = new Map<string, string>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // What follows the name of a table belongs to it.
    if (isToml && /^\s*\[/.test(line)) break;
    const field = (isToml ? /^\s*([\w-]+)\s*=(.*)$/ : /^([\w-]+)[ \t]*:(?=\s|$)(.*)$/).exec(line);
    if (!field) continue;
    const name = field[1]!.toLowerCase();
    const value = field[2]!.trim();
    const more: string[] = [];
    const closing = /^("""|''')/.exec(value)?.[1] ?? (value.startsWith('[') ? ']' : undefined);
    if (!isToml) {
      while (i + 1 < lines.length && /^\s|^$/.test(lines[i + 1]!)) more.push(lines[++i]!.trim());
    } else if (closing && !value.includes(closing, 1)) {
      while (i + 1 < lines.length && !more.at(-1)?.includes(closing)) more.push(lines[++i]!.trim());
    }
    const whole = [value, ...more].filter(Boolean).join(' ');

    let result: string | undefined;
    if (/^[[{]/.test(value)) result = name === 'keyword' && value.startsWith('[') ? firstItem(whole) : undefined;
    else if (!isToml && /^[|>][+\-\d]*\s*(#.*)?$/.test(value)) result = more.filter(Boolean).join(' ');
    else if (!withoutComment(value)) {
      // Lines below an empty value are a list or an object, not a text.
      const item = /^\s*-\s(.*)$/.exec(more.find(Boolean) ?? lines[i + 1] ?? '')?.[1];
      result = name === 'keyword' && item ? scalar(item.trim()) : undefined;
    } else result = quoted(whole) ?? scalar([value, ...more].map(withoutComment).filter(Boolean).join(' '));
    if (result) fields.set(name, result);
  }
  return { fields: Object.fromEntries(fields), body: all.slice(end + 1).join('\n') };
}

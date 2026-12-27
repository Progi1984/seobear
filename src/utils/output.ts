const CODES = { green: 32, red: 31, yellow: 33, cyan: 36, dim: 2, bold: 1 } as const;
export type Color = keyof typeof CODES;

function useColor(stream: NodeJS.WriteStream): boolean {
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR) return process.env.FORCE_COLOR !== '0';
  return Boolean(stream.isTTY);
}

export const paint = (color: Color, text: string, stream: NodeJS.WriteStream = process.stdout) =>
  useColor(stream) ? `\x1b[${CODES[color]}m${text}\x1b[0m` : text;

export const ok = (msg: string) => console.log(`${paint('green', '[OK]')} ${msg}`);
export const ko = (msg: string) => console.error(`${paint('red', '[KO]', process.stderr)} ${msg}`);
export const warn = (msg: string) => console.error(`${paint('yellow', '[WARNING]', process.stderr)} ${msg}`);
export const err = (msg: string) => console.error(`${paint('red', '[ERROR]', process.stderr)} ${msg}`);

/** Page content is untrusted: keep control characters away from terminals and XML. */
// eslint-disable-next-line no-control-regex
export const stripControl = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\ufffe\uffff\p{Cs}]+/gu, ' ');

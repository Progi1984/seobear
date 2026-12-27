const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const RESET = '\x1b[0m';

export const ok = (msg: string) => console.log(`${GREEN}[OK]${RESET} ${msg}`);
export const ko = (msg: string) => console.error(`${RED}[KO]${RESET} ${msg}`);
export const err = (msg: string) => console.error(`${RED}[ERROR]${RESET} ${msg}`);

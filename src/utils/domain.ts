/** Endings under which anyone can have a domain: co.uk, com.au, gouv.fr... */
export const SHARED_SUFFIX = /^(ac|asso|co|com|edu|gob|gouv|gov|govt|ltd|me|ne|net|nhs|nom|or|org|plc|sch)\.[a-z]{2}$/;
/** Hosting services, where each subdomain belongs to someone else. */
const HOSTING = /^(github\.io|gitlab\.io|pages\.dev|workers\.dev|vercel\.app|netlify\.app|web\.app|herokuapp\.com|myshopify\.com|wordpress\.com|blogspot\.com|cloudfront\.net|amazonaws\.com|azurewebsites\.net)$/;

/** blog.example.co.uk: example.co.uk. An approximation: the full list of public suffixes has 10,000 lines. */
export function siteDomain(hostname: string): string {
  // IP addresses have no domain.
  if (hostname.includes(':') || /^[\d.]+$/.test(hostname)) return hostname;
  const labels = hostname.split('.');
  const last = labels.slice(-2).join('.');
  return SHARED_SUFFIX.test(last) || HOSTING.test(last) ? labels.slice(-3).join('.') : last;
}

export const isSameSite = (a: string, b: string) => siteDomain(new URL(a).hostname) === siteDomain(new URL(b).hostname);

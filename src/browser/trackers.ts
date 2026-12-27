import { matchesPattern } from '../core/config';

/**
 * Audits must not count as visits in the statistics of the site. Requests to
 * these services are never sent. `*` matches anything.
 */
const HOSTS = [
  // Google
  'google-analytics.com', 'googletagmanager.com', 'analytics.google.com', 'googleadservices.com', 'doubleclick.net', 'googlesyndication.com',
  // Audience measurement
  'matomo.cloud', 'innocraft.cloud', 'piwik.pro', 'plausible.io', 'usefathom.com', 'simpleanalyticscdn.com', 'simpleanalytics.com',
  'umami.is', 'goatcounter.com', 'cloudflareinsights.com', 'mc.yandex.ru', 'mc.yandex.com', 'hm.baidu.com', 'statcounter.com',
  'xiti.com', 'ati-host.net', 'aticdn.net', 'pa-cd.com', 'chartbeat.com', 'chartbeat.net', 'omtrdc.net', '2o7.net', 'demdex.net',
  'vercel-insights.com', 'static.ahrefs.com', 'analytics.ahrefs.com',
  // Product analytics and session recording
  'segment.io', 'cdn.segment.com', 'mixpanel.com', 'mxpnl.com', 'amplitude.com', 'heapanalytics.com', 'posthog.com', 'hotjar.com', 'hotjar.io',
  'clarity.ms', 'fullstory.com', 'mouseflow.com', 'contentsquare.net', 'contentsquare.com', 'crazyegg.com', 'smartlook.com', 'luckyorange.com',
  // Advertising and marketing
  'connect.facebook.net', 'facebook.com/tr', 'bat.bing.com', 'snap.licdn.com', 'px.ads.linkedin.com', 'analytics.tiktok.com',
  'static.ads-twitter.com', 'analytics.twitter.com', 'ct.pinterest.com', 'criteo.com', 'criteo.net', 'hs-analytics.net', 'hs-scripts.com',
];

/** Files of tools that are often hosted by the site itself, or behind a proxy. */
const PATHS = [
  '/matomo.js', '/matomo.php', '/piwik.js', '/piwik.php', '/js/container_*.js', '/plugins/HeatmapSessionRecording/*',
  '/gtag/js?*', '/gtm.js?*', '/g/collect?*', '/j/collect?*', '/analytics.js', '/_vercel/insights/*', '/cdn-cgi/rum*', '/cdn-cgi/zaraz/*',
];

export const TRACKER_PATTERNS: string[] = [
  ...HOSTS.flatMap((host) => [`*://${host}/*`, `*://*.${host}/*`, ...(host.includes('/') ? [`*://${host}?*`, `*://*.${host}?*`] : [])]),
  ...PATHS.flatMap((path) => (/[*]$/.test(path) ? [`*://*${path}`] : [`*://*${path}`, `*://*${path}?*`])),
];

export type TrackerFilter = (url: string) => boolean;

export const createTrackerFilter = (extra: string[] = []): TrackerFilter => {
  const patterns = [...TRACKER_PATTERNS, ...extra];
  return (url) => patterns.some((pattern) => matchesPattern(pattern, url));
};

/** Asks the tools that were not recognised to leave the visit out. They are free to ignore it. */
export const PRIVACY_HEADERS = { dnt: '1', 'sec-gpc': '1' };

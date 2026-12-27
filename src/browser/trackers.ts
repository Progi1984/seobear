import { matchesPattern } from '../core/config';
import { isSameSite } from '../utils/domain';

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
  'adobedc.net', 'umami.dev', 'vercel-insights.com', 'static.ahrefs.com', 'analytics.ahrefs.com',
  // Product analytics and session recording
  'segment.io', 'segmentapis.com', 'cdn.segment.com', 'mixpanel.com', 'mxpnl.com', 'amplitude.com', 'heapanalytics.com', 'heap-api.com', 'posthog.com', 'hotjar.com', 'hotjar.io',
  'clarity.ms', 'fullstory.com', 'mouseflow.com', 'contentsquare.net', 'contentsquare.com', 'crazyegg.com', 'smartlook.com', 'smartlook.cloud',
  'luckyorange.com', 'luckyorange.net',
  // Advertising and marketing
  'connect.facebook.net', 'facebook.com/tr', 'bat.bing.com', 'bat.bing.net', 'snap.licdn.com', 'px.ads.linkedin.com', 'analytics.tiktok.com',
  'static.ads-twitter.com', 'analytics.twitter.com', 'ct.pinterest.com', 'criteo.com', 'criteo.net', 'hs-analytics.net', 'hs-scripts.com',
  'tr.snapchat.com', 'alb.reddit.com',
];

/** Files of tools that are often hosted by the site itself, or behind a proxy. */
const PATHS = [
  '/matomo.js', '/matomo.php', '/piwik.js', '/piwik.php', '/js/container_*.js', '/plugins/HeatmapSessionRecording/*',
  '/gtag/js?*', '/gtm.js?*', '/_vercel/insights/*', '/cdn-cgi/zaraz/*',
];

const HOST_PATTERNS = HOSTS.flatMap((host) =>
  [`*://${host}/*`, `*://*.${host}/*`, ...(host.includes('/') ? [`*://${host}?*`, `*://*.${host}?*`] : [])]);
const PATH_PATTERNS = PATHS.flatMap((path) => (path.endsWith('*') ? [`*://*${path}`] : [`*://*${path}`, `*://*${path}?*`]));

/**
 * Addresses that only receive statistics. Blocking them alone lets scripts load
 * and run, so that Lighthouse measures what visitors really get.
 */
export const HIT_PATTERNS: string[] = [
  // Google Analytics, including behind a proxy, and Google Ads
  '*://*.google-analytics.com/*collect*', '*://google-analytics.com/*collect*', '*://analytics.google.com/*', '*://*.analytics.google.com/*',
  '*/g/collect?*', '*/j/collect?*', '*://stats.g.doubleclick.net/*', '*://*.doubleclick.net/pagead/viewthroughconversion/*',
  '*://*.googleadservices.com/pagead/conversion/*', '*://www.google.*/ccm/collect*', '*://www.google.*/ads/ga-audiences*', '*://www.google.*/pagead/1p-*',
  '*://ad.doubleclick.net/activity*', '*://ad.doubleclick.net/ddm/activity*', '*://*.fls.doubleclick.net/*', '*://td.doubleclick.net/*',
  '*://*.googlesyndication.com/pagead/gen_204*',
  // Matomo and Piwik PRO
  '*/matomo.php*', '*/piwik.php*', '*/ppms.php*', '*/js/tracker.php*', '*/matomo/js/?*', '*/piwik/js/?*', '*/plugins/HeatmapSessionRecording/configs.php*',
  // Other audience measurement
  '*://plausible.io/api/event*', '*://cdn.usefathom.com/?*', '*://queue.simpleanalyticscdn.com/*', '*://*.umami.is/api/send*', '*://*.umami.dev/api/send*',
  '*://*.goatcounter.com/count*', '*/cdn-cgi/rum*', '*://mc.yandex.*/watch/*', '*://mc.yandex.*/webvisor/*', '*://hm.baidu.com/hm.gif*', '*://c.statcounter.com/*',
  '*://*.xiti.com/*', '*://*.ati-host.net/*', '*://*.pa-cd.com/*', '*://ping.chartbeat.net/*', '*/b/ss/*', '*/ee/v1/interact*', '*/ee/v1/collect*', '*://*.demdex.net/*',
  '*/_vercel/insights/view*', '*/_vercel/insights/event*', '*://analytics.ahrefs.com/api/*',
  // Product analytics and session recording
  '*://api.segment.io/*', '*://*.segmentapis.com/v1/*', '*://api*.mixpanel.com/*', '*://api*.amplitude.com/*', '*://heapanalytics.com/h?*', '*://c.*heap-api.com/*',
  '*://*.posthog.com/e/*', '*://*.posthog.com/i/*', '*://*.posthog.com/s/*',
  '*://*.hotjar.io/*', '*://in.hotjar.com/*', '*://ws*.hotjar.com/*', '*://n*.mouseflow.com/*', '*://o*.mouseflow.com/*',
  '*://track*.crazyegg.com/*', '*://*.smartlook.cloud/*', '*://in.luckyorange.com/*', '*://*.clarity.ms/collect*', '*://rs.fullstory.com/*', '*://*.contentsquare.net/*pageview*',
  // Advertising and marketing
  '*://*.facebook.com/tr?*', '*://*.facebook.com/tr/*', '*://bat.bing.com/action/*', '*://bat.bing.net/action*', '*://px.ads.linkedin.com/*', '*://analytics.tiktok.com/api/*',
  '*://analytics.twitter.com/*', '*://t.co/i/adsct*', '*://t.co/1/i/adsct*', '*://ct.pinterest.com/*', '*://track*.hubspot.com/*',
  '*://*widget*.criteo.com/event*', '*://tr*.snapchat.com/*', '*://alb.reddit.com/*',
];

/** Links of advertisements: following them counts as a click. */
const CLICK_PATTERNS = ['*://*.doubleclick.net/*', '*://*.googleadservices.com/*', '*://*.googlesyndication.com/*'];

/** `page` is the page that needs the URL: the site of a tool may be audited like any other. */
export type TrackerFilter = (url: string, page?: string) => boolean;

/** Without the parameters: some contain the address of another page. */
const withoutQuery = (url: string) => {
  const end = url.indexOf('?');
  return end === -1 ? url : url.slice(0, end + 1);
};
const matches = (patterns: string[], url: string) => patterns.some((pattern) => matchesPattern(pattern, url));

/** Everything that comes from a tracker, scripts included. */
export const createTrackerFilter = (extra: string[] = []): TrackerFilter => (url, page) => {
  const address = withoutQuery(url);
  return matches(extra, url) || matches(PATH_PATTERNS, address) || matches(HIT_PATTERNS, address)
    || (matches(HOST_PATTERNS, address) && !(page && isSameSite(url, page)));
};

/** Links that record a visit or a click. A link to the home page of a tool is a link like any other. */
export const createTrackingLinkFilter = (extra: string[] = []): ((url: string) => boolean) => (url) => {
  const address = withoutQuery(url);
  return matches(extra, url) || matches(HIT_PATTERNS, address) || matches(CLICK_PATTERNS, address);
};

/** Asks the tools that were not recognised to leave the visit out. They are free to ignore it. */
export const PRIVACY_HEADERS = { dnt: '1', 'sec-gpc': '1' };

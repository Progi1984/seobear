import type { IncomingMessage, ServerResponse } from 'node:http';
import { test, expect } from '@playwright/test';
import { aiAccess, AI_BOTS } from '../../src/commands/aiAccess';
import { defaultConfig } from '../../src/core/config';
import type { Report } from '../../src/core/types';
import { HttpClient } from '../../src/http/client';
import { startServer } from '../helpers/server';

const words = Array.from({ length: 100 }, (_, i) => `word${i}`).join(' ');
const text = `<p>${words}</p>`;
type Answer = { status?: number; body?: string; headers?: Record<string, string> };
const isRobot = (agent: string) => AI_BOTS.some((bot) => bot.userAgent === agent);

async function run(page: (agent: string, req: IncomingMessage) => Answer, robots: string | ((agent: string) => Answer) = '', path = '/'): Promise<Report> {
  const send = (res: ServerResponse, { status = 200, body = '', headers = {} }: Answer, type = 'text/html') => {
    res.writeHead(status, { 'content-type': type, ...headers });
    res.end(body);
  };
  const server = await startServer((req, res) => {
    const agent = req.headers['user-agent'] ?? '';
    if (req.url === '/robots.txt') return send(res, typeof robots === 'string' ? { body: robots } : robots(agent), 'text/plain');
    send(res, page(agent, req));
  });
  try {
    return await aiAccess(`${server.url}${path}`, new HttpClient({ retries: 0 }), defaultConfig(), 0);
  } finally {
    await server.close();
  }
}
const row = (report: Report, name: string) => report.table!.rows.find((r) => r[0] === name)!.slice(3, 5);
const rules = (report: Report) => [...new Set(report.findings.map((f) => f.rule))];

test('compares robots.txt, the firewall and the content', async () => {
  const report = await run((agent) => {
    if (/GPTBot|CCBot|Googlebot/.test(agent)) return { status: 403, body: text };
    if (/PerplexityBot/.test(agent)) return { headers: { 'cf-mitigated': 'challenge' }, body: text };
    return { body: /ClaudeBot/.test(agent) ? '<p>Please wait</p>' : /Claude-User/.test(agent) ? text + text : text };
  }, 'User-agent: CCBot\nUser-agent: ChatGPT-User\nDisallow: /');
  // CCBot is refused on purpose: robots.txt says so.
  expect(report.findings.map((f) => [f.rule, f.message.split(' ')[0]])).toEqual([
    ['ai-bot-content', 'ClaudeBot'], ['ai-bot-refused', 'GPTBot'], ['ai-bot-refused', 'PerplexityBot'],
  ]);
  expect(report.stats['Robots that can read the page']).toBe('6/11');
  expect(row(report, 'Claude-User')).toEqual(['allowed', 'more content']);
  expect(row(report, 'CCBot')).toEqual(['blocked', 'refused: HTTP 403']);
  expect(row(report, 'ChatGPT-User')).toEqual(['blocked, may ignore it', 'same as visitors']);
  expect(row(report, 'Googlebot')).toEqual(['allowed', 'refused: HTTP 403 (maybe the imitation only)']);
});

test('reads robots.txt as robots do', async () => {
  const blocks = 'User-agent: GPTBot\nDisallow: /';
  const refuses = (answer: Answer) => (agent: string) => (/seobear/.test(agent) ? answer : { body: blocks });
  for (const answer of [{ status: 403 }, { body: '<html>Checking your browser</html>' }]) {
    const report = await run((agent) => ({ status: /GPTBot/.test(agent) ? 403 : 200, body: text }), refuses(answer));
    expect(report.findings).toEqual([]);
    expect(row(report, 'GPTBot')[0]).toBe('blocked');
  }
  const down = await run(() => ({ body: text }), () => ({ status: 503 }));
  expect(down.findings.map((f) => [f.rule, f.message])).toEqual([['ai-robots-txt', 'robots.txt cannot be read (HTTP 503): robots stay away']]);
  expect(down.stats['Robots that can read the page']).toBe('2/11');
  expect((await run(() => ({ body: text }), () => ({ status: 404 }))).stats['Robots that can read the page']).toBe('11/11');

  const other = await startServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(req.url === '/robots.txt' ? 'User-agent: *\nDisallow: /' : text);
  });
  try {
    const moved = await run(() => ({ status: 301, headers: { location: `${other.url}/` } }));
    expect(row(moved, 'GPTBot')).toEqual(['blocked', 'same as visitors']);
  } finally {
    await other.close();
  }
});

test('tells the refusal of a robot from a limit of requests', async () => {
  let visits = 0;
  const passing = await run(() => ({ status: ++visits === 3 ? 503 : 200, body: text }));
  expect(passing.findings).toEqual([]);
  expect(passing.failures).toBeUndefined();

  visits = 0;
  const limited = await run(() => ({ status: ++visits > 3 ? 429 : 200, body: text }));
  expect(limited.findings).toEqual([]);
  expect(limited.failures).toEqual([expect.stringContaining('(HTTP 429), 9 robot(s) not tested')]);
  expect(limited.stats['Robots that can read the page']).toBe('2/2');
  expect(visits).toBe(5);
});

test('spots pages that only robots get', async () => {
  const forRobots = (answer: Answer, body = text) => run((agent) => (isRobot(agent) ? answer : { body }));
  const contact = '<h1>Contact</h1><p>1 street of Paris, open every day from nine to noon</p>';
  for (const report of [
    await forRobots({ body: '<p>blocked by the rules of this site</p>'.repeat(30) }),
    await forRobots({ body: '<p>Go away</p>' }, contact),
    await forRobots({ body: text, headers: { 'x-robots-tag': 'noindex' } }),
    await forRobots({ body: '{}', headers: { 'content-type': 'application/json' } }),
  ]) expect([rules(report), report.findings.length]).toEqual([['ai-bot-content'], 11]);
  expect(rules(await forRobots({ body: '<h1>Access denied</h1>' }, contact))).toEqual(['ai-bot-refused']);

  const moved = await run((agent, req) => (req.url === '/robots' ? { body: '<p>Welcome robots</p>' } : isRobot(agent) ? { status: 302, headers: { location: '/robots' } } : { body: text }));
  expect(moved.findings[0].message).toMatch(/another page, sent to http.*\/robots \(2 words, visitors 100\)/);
  // A few words change at each visit.
  let visits = 0;
  expect((await run(() => ({ body: `${text}<p>${++visits} visits</p>` }))).findings).toEqual([]);
});

test('only blames JavaScript for pages that need it', async () => {
  const of = async (body: string, headers = {}) => rules(await run(() => ({ body, headers })));
  expect(await of('<div id="app"></div><script src="/main.js"></script>')).toEqual(['ai-bot-js']);
  expect(await of('<p>Loading the shop now, thanks</p><noscript>Please enable JavaScript</noscript><script src="/main.js"></script>')).toEqual(['ai-bot-js']);
  expect(await of('<h1>Contact</h1><p>1 street, Paris. Protected by reCAPTCHA</p><script src="/stats.js"></script>')).toEqual([]);
  expect(await of('%PDF-1.4', { 'content-type': 'application/pdf' })).toEqual([]);
});

test('says nothing about robots when visitors are refused', async () => {
  await expect(run(() => ({ status: 403 }))).rejects.toThrow('browser either: HTTP 403');
  await expect(run(() => ({ body: '<title>Just a moment...</title>' }))).rejects.toThrow('a screen against robots');
});

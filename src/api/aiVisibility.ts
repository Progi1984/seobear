import type { Config } from '../core/config';
import { createReport, toFindings } from '../core/report';
import type { Finding, Report, RuleMeta } from '../core/types';
import { parseTarget, UsageError } from '../utils/target';
import { ApiClient, forEachTolerant, requireEnv, type ApiOptions } from './request';

export const AI_RULES = [
  { id: 'ai-competitors-only', severity: 'warning', category: 'ai', description: 'An AI assistant recommends competitors without the brand' },
  { id: 'ai-not-mentioned', severity: 'info', category: 'ai', description: 'An AI assistant does not mention the brand' },
  { id: 'ai-not-cited', severity: 'info', category: 'ai', description: 'An AI assistant mentions the brand without citing its site' },
] as const satisfies readonly RuleMeta[];

export interface AiAnswer {
  text: string;
  /** URLs of the sources. */
  sources: string[];
}
type Ask = (prompt: string) => Promise<AiAnswer>;

/** Reasoning counts too. Only the tokens used are billed. */
const MAX_TOKENS = 16_000;
const MAX_CONTINUATIONS = 5;

/** OpenAI and Perplexity: an answer cut short says nothing about the brand. */
function checkStatus(service: string, data: { status?: string; error?: { message?: string } | null; incomplete_details?: { reason?: string } | null }): void {
  if (!data.status || data.status === 'completed') return;
  const reason = data.error?.message ?? data.incomplete_details?.reason;
  throw new Error(`${service}: answer ${data.status}${reason ? ` (${reason})` : ''}`);
}

/** Assistants, with web search on. Models are chosen by the user: they change too often to be fixed here. */
const PROVIDERS: Record<string, (model: string, api: ApiClient) => Ask> = {
  openai(model, api) {
    const key = requireEnv('OPENAI_API_KEY', 'Create one at https://platform.openai.com/api-keys.');
    type Output = { type: string; content?: { type: string; text?: string; refusal?: string; annotations?: { type: string; url?: string }[] }[] };
    return async (input) => {
      const { data } = await api.call<{ status?: string; output: Output[] }>({
        service: 'OpenAI', url: 'https://api.openai.com/v1/responses',
        headers: { authorization: `Bearer ${key}` },
        json: { model, input, tools: [{ type: 'web_search' }] },
      });
      checkStatus('OpenAI', data);
      const content = data.output.filter((o) => o.type === 'message').flatMap((o) => o.content ?? []);
      if (content.some((c) => c.type === 'refusal')) throw new Error('OpenAI: the model refused to answer');
      return {
        text: content.map((c) => c.text ?? '').join('\n'),
        sources: content.flatMap((c) => (c.annotations ?? []).flatMap((a) => (a.type === 'url_citation' && a.url ? [a.url] : []))),
      };
    };
  },

  anthropic(model, api) {
    const key = requireEnv('ANTHROPIC_API_KEY', 'Create one at https://platform.claude.com/settings/keys.');
    type Block = { type: string; text?: string; citations?: { url?: string }[] | null };
    return async (prompt) => {
      const messages: { role: string; content: unknown }[] = [{ role: 'user', content: prompt }];
      const blocks: Block[] = [];
      let stopReason = '';
      for (let i = 0; i <= MAX_CONTINUATIONS; i++) {
        const { data } = await api.call<{ content: Block[]; stop_reason: string }>({
          service: 'Anthropic', url: 'https://api.anthropic.com/v1/messages',
          headers: { 'x-api-key': key, 'anthropic-version': '2026-10-21' },
          json: { model, max_tokens: MAX_TOKENS, messages, tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }] },
        });
        blocks.push(...data.content);
        stopReason = data.stop_reason;
        if (stopReason !== 'pause_turn') break;
        // A long search was paused: send the turn back to continue it.
        messages.push({ role: 'assistant', content: data.content });
      }
      if (stopReason !== 'end_turn' && stopReason !== 'stop_sequence') throw new Error(`Anthropic: incomplete answer (${stopReason})`);
      const texts = blocks.filter((b) => b.type === 'text');
      return {
        text: texts.map((b) => b.text ?? '').join(''),
        sources: texts.flatMap((b) => (b.citations ?? []).flatMap((c) => c.url ?? [])),
      };
    };
  },

  perplexity(effort, api) {
    const key = requireEnv('PERPLEXITY_API_KEY', 'Create one in the API settings of Perplexity.');
    type Output = { type: string; content?: { type: string; text?: string; annotations?: { url?: string }[] }[]; results?: { id?: number; url: string }[] };
    return async (question) => {
      // Without markers, nothing tells the sources of the answer from the other pages found.
      const input = `${question}\n\nCite your sources inline using bracketed markers, one source per bracket, like [1][2].`;
      const { data } = await api.call<{ status?: string; output: Output[] }>({
        service: 'Perplexity', url: 'https://api.perplexity.ai/v1/agent',
        headers: { authorization: `Bearer ${key}` },
        json: { effort, input },
      });
      checkStatus('Perplexity', data);
      const content = data.output.filter((o) => o.type === 'message').flatMap((o) => o.content ?? []);
      const text = content.map((c) => c.text ?? '').join('\n');
      const cited = new Set([...text.matchAll(/\[(?:web:)?(\d+)\]/g)].map((m) => Number(m[1])));
      const results = data.output.filter((o) => o.type === 'search_results').flatMap((o) => o.results ?? []);
      return {
        text,
        sources: [
          ...results.filter((r) => (r.id !== undefined && cited.has(r.id)) || text.includes(r.url)).map((r) => r.url),
          ...content.flatMap((c) => (c.annotations ?? []).flatMap((a) => a.url ?? [])),
        ],
      };
    };
  },
};

/** `openai:<model>`, `anthropic:<model>` or `perplexity:<effort>`. */
export function createAssistant(spec: string, options: ApiOptions = {}): { name: string; ask: Ask } {
  const separator = spec.indexOf(':');
  const provider = spec.slice(0, separator);
  const model = spec.slice(separator + 1);
  const create = Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider] : undefined;
  if (separator < 1 || !model || !create) {
    throw new UsageError(`Invalid assistant "${spec}": expected openai:<model>, anthropic:<model> or perplexity:<effort>`);
  }
  // No retry: each question is billed.
  return { name: spec, ask: create(model, new ApiClient({ timeoutMs: 300_000, retries: 0, ...options })) };
}

/** Typographic variants of the same name: apostrophes, hyphens, spaces, separate accents. */
const plain = (text: string) =>
  text.normalize('NFKC').replace(/[\u200b-\u200d\u2060\u00ad]/g, '').replace(/[‘’ʼ]/g, "'").replace(/[‐‑‒–]/g, '-').replace(/\s+/g, ' ');

/** Whole word search, whatever the case. */
export function mentions(text: string, name: string): boolean {
  const escaped = plain(name).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'iu').test(plain(text));
}

const isOn = (url: string, host: string) => {
  try {
    const { hostname } = new URL(url);
    return hostname === host || hostname.endsWith(`.${host}`);
  } catch {
    return false;
  }
};

export interface VisibilityOptions {
  brand: string;
  site: string;
  competitors: string[];
  /** Times each question is asked, as answers vary. */
  runs?: number;
}

export async function aiVisibility(
  assistants: { name: string; ask: Ask }[],
  prompts: string[],
  options: VisibilityOptions,
  config: Config,
): Promise<Report> {
  const host = parseTarget(options.site).hostname.replace(/^www\./, '');
  if (!options.brand.trim()) throw new UsageError('The name of the brand is empty');
  // Each answer is billed: nothing is asked twice by mistake.
  const questions = [...new Set(prompts.map((p) => p.trim()).filter(Boolean))];
  const unique = [...new Map(assistants.map((a) => [a.name, a])).values()];
  const names = [...new Set(options.competitors.map((c) => c.trim()).filter(Boolean))];
  const runs = options.runs ?? 1;
  // The whole list, then again: if the quota runs out, all the questions suffer alike.
  const requests = Array.from({ length: runs }, (_, i) => questions.map((prompt) => ({ prompt, run: i + 1 }))).flat();
  const failures: string[] = [];
  const errors: Error[] = [];
  // One by one for each assistant: a refused key must not stop the others.
  const jobs = (await Promise.all(unique.map(async ({ name, ask }) => {
    const answers = new Map<(typeof requests)[number], AiAnswer>();
    try {
      failures.push(...await forEachTolerant(requests, 3, ({ prompt, run }) => `${name}: ${prompt}${runs > 1 ? ` (${run}/${runs})` : ''}`, async (request) => {
        const answer = await ask(request.prompt);
        if (!answer.text.trim()) throw new Error('empty answer');
        answers.set(request, answer);
      }));
    } catch (error) {
      errors.push(error as Error);
      failures.push(`${name}: no answer, ${(error as Error).message}`);
    }
    return requests.flatMap((request) => {
      const answer = answers.get(request);
      return answer ? [{ name, prompt: request.prompt, answer }] : [];
    });
  }))).flat();
  if (!jobs.length) throw errors[0] ?? new UsageError('No prompt');

  const details = jobs.map(({ name, prompt, answer: { text, sources } }) => ({
    assistant: name, prompt, mentioned: mentions(text, options.brand), cited: sources.some((url) => isOn(url, host)),
    competitors: names.filter((c) => mentions(text, c)), sources: [...new Set(sources)], answer: text,
  }));
  // One finding for each question, however many times it was asked.
  const findings: Finding[] = unique.flatMap(({ name }) => questions.flatMap((prompt) => {
    const own = details.filter((d) => d.assistant === name && d.prompt === prompt);
    const without = own.filter((d) => !d.mentioned);
    const where = `${name}: ${prompt}`;
    if (without.length * 2 > own.length) {
      const share = own.length > 1 ? ` from ${without.length} of ${own.length} answers` : '';
      const competitors = names.filter((c) => without.some((d) => d.competitors.includes(c)));
      return competitors.length
        ? toFindings(AI_RULES[0], { message: `${options.brand} is absent${share}, unlike ${competitors.length} competitor(s)`, details: competitors }, where, config)
        : toFindings(AI_RULES[1], share ? `${options.brand} is absent${share}` : `${options.brand} is not mentioned`, where, config);
    }
    return own.length && !own.some((d) => d.cited) ? toFindings(AI_RULES[2], `${options.brand} is mentioned but ${host} is not cited`, where, config) : [];
  }));

  const percent = (list: typeof details, test: (d: (typeof details)[number]) => boolean) =>
    (list.length ? `${Math.round((list.filter(test).length / list.length) * 100)}%` : 'n/a');
  return createReport({
    command: 'ai:visibility', target: `${options.brand} (${host})`, findings, failures,
    stats: {
      Answers: details.length,
      'Brand mentioned': percent(details, (d) => d.mentioned),
      'Site cited': percent(details, (d) => d.cited),
      ...Object.fromEntries(names.map((c) => [`${c} mentioned`, percent(details, (d) => d.competitors.includes(c))])),
    },
    table: {
      columns: ['assistant', 'mentioned', 'cited', 'answers'],
      rows: unique.map(({ name }) => {
        const own = details.filter((d) => d.assistant === name);
        return [name, percent(own, (d) => d.mentioned), percent(own, (d) => d.cited), own.length];
      }),
    },
    data: { brand: options.brand, site: host, answers: details },
  }, config);
}

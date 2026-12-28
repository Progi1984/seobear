import type { Config } from '../core/config';
import { createReport, toFindings } from '../core/report';
import type { Finding, Report, RuleMeta } from '../core/types';
import { forEachLimit } from '../crawl/pool';
import { parseTarget, UsageError } from '../utils/target';
import { ApiClient, requireEnv, type ApiOptions } from './request';

export const AI_RULES: RuleMeta[] = [
  { id: 'ai-competitors-only', severity: 'warning', category: 'ai', description: 'An AI assistant recommends competitors without the brand' },
  { id: 'ai-not-mentioned', severity: 'info', category: 'ai', description: 'An AI assistant does not mention the brand' },
  { id: 'ai-not-cited', severity: 'info', category: 'ai', description: 'An AI assistant mentions the brand without citing its site' },
];

export interface AiAnswer {
  text: string;
  /** URLs of the sources. */
  sources: string[];
}
type Ask = (prompt: string) => Promise<AiAnswer>;

const MAX_TOKENS = 4096;
const MAX_CONTINUATIONS = 5;

/** Assistants, with web search on. Models are chosen by the user: they change too often to be fixed here. */
const PROVIDERS: Record<string, (model: string, api: ApiClient) => Ask> = {
  openai(model, api) {
    const key = requireEnv('OPENAI_API_KEY', 'Create one at https://platform.openai.com/api-keys.');
    type Output = { type: string; content?: { type: string; text?: string; annotations?: { type: string; url?: string }[] }[] };
    return async (input) => {
      const { data } = await api.call<{ output: Output[] }>({
        service: 'OpenAI', url: 'https://api.openai.com/v1/responses',
        headers: { authorization: `Bearer ${key}` },
        json: { model, input, tools: [{ type: 'web_search' }] },
      });
      const content = data.output.filter((o) => o.type === 'message').flatMap((o) => o.content ?? []);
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
      for (let i = 0; i <= MAX_CONTINUATIONS; i++) {
        const { data } = await api.call<{ content: Block[]; stop_reason: string }>({
          service: 'Anthropic', url: 'https://api.anthropic.com/v1/messages',
          headers: { 'x-api-key': key, 'anthropic-version': '2026-10-21' },
          json: { model, max_tokens: MAX_TOKENS, messages, tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }] },
        });
        blocks.push(...data.content);
        if (data.stop_reason !== 'pause_turn') break;
        // A long search was paused: send the turn back to continue it.
        messages.push({ role: 'assistant', content: data.content });
      }
      const texts = blocks.filter((b) => b.type === 'text');
      return {
        text: texts.map((b) => b.text ?? '').join(''),
        sources: texts.flatMap((b) => (b.citations ?? []).flatMap((c) => c.url ?? [])),
      };
    };
  },

  perplexity(effort, api) {
    const key = requireEnv('PERPLEXITY_API_KEY', 'Create one in the API settings of Perplexity.');
    type Output = { type: string; content?: { type: string; text?: string }[]; results?: { url: string }[] };
    return async (input) => {
      const { data } = await api.call<{ output: Output[] }>({
        service: 'Perplexity', url: 'https://api.perplexity.ai/v1/agent',
        headers: { authorization: `Bearer ${key}` },
        json: { effort, input },
      });
      return {
        text: data.output.filter((o) => o.type === 'message').flatMap((o) => (o.content ?? []).map((c) => c.text ?? '')).join('\n'),
        sources: data.output.filter((o) => o.type === 'search_results').flatMap((o) => (o.results ?? []).map((r) => r.url)),
      };
    };
  },
};

/** `openai:<model>`, `anthropic:<model>` or `perplexity:<effort>`. */
export function createAssistant(spec: string, options: ApiOptions = {}): { name: string; ask: Ask } {
  const separator = spec.indexOf(':');
  const provider = spec.slice(0, separator);
  const model = spec.slice(separator + 1);
  if (separator < 1 || !model || !Object.hasOwn(PROVIDERS, provider)) {
    throw new UsageError(`Invalid assistant "${spec}": expected openai:<model>, anthropic:<model> or perplexity:<effort>`);
  }
  // No retry: each question is billed.
  return { name: spec, ask: PROVIDERS[provider](model, new ApiClient({ timeoutMs: 300_000, retries: 0, ...options })) };
}

/** Whole word search, whatever the case. */
export function mentions(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'iu').test(text);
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
}

export async function aiVisibility(
  assistants: { name: string; ask: Ask }[],
  prompts: string[],
  options: VisibilityOptions,
  config: Config,
): Promise<Report> {
  const host = parseTarget(options.site).hostname.replace(/^www\./, '');
  const jobs = assistants.flatMap(({ name, ask }) => prompts.map((prompt) => ({ name, ask, prompt })));
  const answers = new Map<(typeof jobs)[number], AiAnswer>();
  await forEachLimit(jobs, 3, async (job) => void answers.set(job, await job.ask(job.prompt)));

  const findings: Finding[] = [];
  const details = jobs.map((job) => {
    const { text, sources } = answers.get(job)!;
    const mentioned = mentions(text, options.brand);
    const cited = sources.some((url) => isOn(url, host));
    const competitors = options.competitors.filter((c) => mentions(text, c));
    const where = `${job.name}: ${job.prompt}`;
    if (!mentioned && competitors.length) {
      findings.push(...toFindings(AI_RULES[0], { message: `${options.brand} is absent, unlike ${competitors.length} competitor(s)`, details: competitors }, where, config));
    } else if (!mentioned) {
      findings.push(...toFindings(AI_RULES[1], `${options.brand} is not mentioned`, where, config));
    } else if (!cited) {
      findings.push(...toFindings(AI_RULES[2], `${options.brand} is mentioned but ${host} is not cited`, where, config));
    }
    return { assistant: job.name, prompt: job.prompt, mentioned, cited, competitors, sources: [...new Set(sources)], answer: text };
  });

  const percent = (list: typeof details, test: (d: (typeof details)[number]) => boolean) =>
    `${list.length ? Math.round((list.filter(test).length / list.length) * 100) : 0}%`;
  const names = [...assistants.map((a) => a.name)];
  return createReport({
    command: 'ai:visibility', target: `${options.brand} (${host})`, findings,
    stats: {
      Answers: details.length,
      'Brand mentioned': percent(details, (d) => d.mentioned),
      'Site cited': percent(details, (d) => d.cited),
      ...Object.fromEntries(options.competitors.map((c) => [`${c} mentioned`, percent(details, (d) => d.competitors.includes(c))])),
    },
    table: {
      columns: ['assistant', 'mentioned', 'cited', 'answers'],
      rows: names.map((name) => {
        const own = details.filter((d) => d.assistant === name);
        return [name, percent(own, (d) => d.mentioned), percent(own, (d) => d.cited), own.length];
      }),
    },
    data: { answers: details },
  }, config);
}

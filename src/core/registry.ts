import { LIGHTHOUSE_RULES } from '../browser/lighthouse';
import { SITE_RULES } from '../crawl/rules';
import { PAGE_RULES, UNREACHABLE } from '../page/rules';
import type { RuleMeta } from './types';

export const ALL_RULES: RuleMeta[] = [UNREACHABLE, ...PAGE_RULES, ...SITE_RULES, ...LIGHTHOUSE_RULES];
export const RULE_IDS: ReadonlySet<string> = new Set(ALL_RULES.map((r) => r.id));

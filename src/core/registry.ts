import { BING_RULES } from '../api/bing';
import { CRUX_RULES } from '../api/crux';
import { GSC_RULES } from '../api/searchConsole';
import { LIGHTHOUSE_RULES } from '../browser/lighthouse';
import { LOG_RULES } from '../commands/logs';
import { SITE_RULES } from '../crawl/rules';
import { PAGE_RULES, UNREACHABLE } from '../page/rules';
import type { RuleMeta } from './types';

export const ALL_RULES: RuleMeta[] = [
  UNREACHABLE,
  ...PAGE_RULES,
  ...SITE_RULES,
  ...LIGHTHOUSE_RULES,
  ...CRUX_RULES,
  ...GSC_RULES,
  ...BING_RULES,
  ...LOG_RULES,
];
export const RULE_IDS: ReadonlySet<string> = new Set(ALL_RULES.map((r) => r.id));

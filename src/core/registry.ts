import { AI_RULES } from '../api/aiVisibility';
import { BING_RULES } from '../api/bing';
import { DECAY_RULES } from '../api/contentDecay';
import { CRUX_RULES } from '../api/crux';
import { GSC_RULES } from '../api/searchConsole';
import { LIGHTHOUSE_RULES } from '../browser/lighthouse';
import { AI_ACCESS_RULES } from '../commands/aiAccess';
import { AI_HISTORY_RULES } from '../commands/aiHistory';
import { CITABILITY_SCORE_RULES } from '../commands/citability';
import { LOG_RULES } from '../commands/logs';
import { RANK_RULES } from '../commands/rank';
import { SITE_RULES } from '../crawl/rules';
import { CITABILITY_RULES } from '../page/citability';
import { CONTENT_RULES } from '../page/content';
import { PAGE_RULES, UNREACHABLE } from '../page/rules';
import { SIGNAL_RULES } from './signals';
import type { RuleMeta } from './types';

export const ALL_RULES: RuleMeta[] = [
  UNREACHABLE,
  ...PAGE_RULES,
  ...SITE_RULES,
  ...LIGHTHOUSE_RULES,
  ...CRUX_RULES,
  ...GSC_RULES,
  ...DECAY_RULES,
  ...BING_RULES,
  ...LOG_RULES,
  ...RANK_RULES,
  ...AI_RULES,
  ...AI_HISTORY_RULES,
  ...AI_ACCESS_RULES,
  ...CONTENT_RULES,
  ...CITABILITY_RULES,
  ...CITABILITY_SCORE_RULES,
  ...SIGNAL_RULES,
];
export const RULE_IDS: ReadonlySet<string> = new Set(ALL_RULES.map((r) => r.id));

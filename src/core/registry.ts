import { PAGE_RULES } from '../page/rules';
import type { RuleMeta } from './types';

export const ALL_RULES: RuleMeta[] = [...PAGE_RULES];
export const RULE_IDS: ReadonlySet<string> = new Set(ALL_RULES.map((r) => r.id));

import { test, expect } from '@playwright/test';
import { ADVICE } from '../../src/core/advice';
import { RULE_IDS } from '../../src/core/registry';

test('every rule tells how to fix the problem', () => {
  expect(Object.keys(ADVICE).sort()).toEqual([...RULE_IDS].sort());
});

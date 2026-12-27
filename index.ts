#!/usr/bin/env node

import { Command } from 'commander';
import { checkHttpsRedirect } from './src/commands/doctorHttps';
import { checkWwwRedirect } from './src/commands/doctorWww';
import { ok, ko, err } from './src/utils/output';

const program = new Command();

program
  .name('seobear')
  .description('SEO analysis CLI')
  .version('1.0.0');

program
  .command('doctor:https <domain>')
  .description('Check that HTTP redirects to HTTPS')
  .action(async (domain: string) => {
    try {
      const result = await checkHttpsRedirect(domain);
      if (result.success) {
        ok(`${domain} - HTTP redirects to HTTPS (${result.finalUrl})`);
      } else {
        ko(`${domain} - HTTP does NOT redirect to HTTPS (final: ${result.finalUrl})`);
        process.exit(1);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      err(`${domain} - ${message}`);
      process.exit(1);
    }
  });

program
  .command('doctor:www <domain>')
  .description('Check that non-www redirects to www')
  .action(async (domain: string) => {
    try {
      const result = await checkWwwRedirect(domain);
      if (result.success) {
        ok(`${domain} - non-www redirects to www (${result.finalUrl})`);
      } else {
        ko(`${domain} - non-www does NOT redirect to www (final: ${result.finalUrl})`);
        process.exit(1);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      err(`${domain} - ${message}`);
      process.exit(1);
    }
  });

program.parse();

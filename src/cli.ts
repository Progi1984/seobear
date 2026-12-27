import { Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import { checkHttpsRedirect, type DoctorResult } from './commands/doctorHttps';
import { checkWwwRedirect, type WwwPreference } from './commands/doctorWww';
import { HttpClient } from './http/client';
import { EXIT_ERROR, EXIT_FAILED, EXIT_OK } from './utils/exitCodes';
import { err, ko, ok } from './utils/output';
import { VERSION } from './utils/version';

export function positiveInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new InvalidArgumentError('expected a positive integer.');
  return n;
}

interface NetworkOptions {
  timeout: number;
}

const withNetworkOptions = (command: Command) =>
  command.option('--timeout <ms>', 'time allowed for each request', positiveInt, 15_000);

function reportDoctor(domain: string, result: DoctorResult): void {
  if (result.success) {
    ok(`${domain} - ${result.message}`);
  } else {
    ko(`${domain} - ${result.message}`);
    process.exitCode = EXIT_FAILED;
  }
}

export function buildProgram(): Command {
  const program = new Command();
  program.name('seobear').description('SEO analysis CLI').version(VERSION).exitOverride();

  withNetworkOptions(
    program.command('doctor:https <domain>').description('Check that HTTP redirects to HTTPS'),
  ).action(async (domain: string, options: NetworkOptions) => {
    reportDoctor(domain, await checkHttpsRedirect(domain, new HttpClient({ timeoutMs: options.timeout })));
  });

  withNetworkOptions(
    program
      .command('doctor:www <domain>')
      .description('Check that www and non-www end on a single host')
      .addOption(new Option('--prefer <host>', 'host expected').choices(['any', 'www', 'apex']).default('any')),
  ).action(async (domain: string, options: NetworkOptions & { prefer: WwwPreference }) => {
    const client = new HttpClient({ timeoutMs: options.timeout });
    reportDoctor(domain, await checkWwwRedirect(domain, options.prefer, client));
  });

  return program;
}

export async function run(argv: string[]): Promise<void> {
  try {
    await buildProgram().parseAsync(argv);
  } catch (error) {
    if (error instanceof CommanderError) {
      // Commander has already printed its message.
      process.exitCode = error.exitCode === 0 ? EXIT_OK : EXIT_ERROR;
      return;
    }
    err(error instanceof Error ? error.message : String(error));
    process.exitCode = EXIT_ERROR;
  }
}

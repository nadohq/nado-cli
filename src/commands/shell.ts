import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';

import chalk from 'chalk';
import { Command, CommanderError } from 'commander';

import { ensureConfigDir } from '../config.js';
import { setSharedReadline } from '../utils/confirm.js';

const HISTORY_FILE = path.join(os.homedir(), '.config', 'nado', 'history');
const MAX_HISTORY = 1000;
const SENSITIVE_HISTORY_PATTERNS = [
  /\bauth\s+set\s+private-key\b/i,
  /\bprivate[-_ ]?key\b[^\n]*0x[0-9a-f]{64}\b/i,
  /\bprivate[-_ ]?key\b[^\n]*\b[0-9a-f]{64}\b/i,
  /\bPRIVATE_KEY\s*=/i,
];

export function createShellCommand(program: Command): Command {
  return new Command('shell')
    .description('Interactive REPL')
    .action(async () => {
      await startShell(program);
    });
}

async function startShell(program: Command): Promise<void> {
  const history = loadHistory();

  applyExitOverride(program);
  program.configureOutput({
    writeOut: (str) => process.stdout.write(str),
    writeErr: (str) => process.stderr.write(str),
  });

  const completions = [
    'exit',
    'quit',
    'clear',
    'help',
    ...buildCompletions(program),
  ];

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: chalk.green('nado') + chalk.dim('> '),
    completer: (line: string): [string[], string] => {
      const hits = completions.filter((c) => c.startsWith(line));
      return [hits.length ? hits : completions, line];
    },
    history,
    historySize: MAX_HISTORY,
  });

  setSharedReadline(rl);

  console.log(
    chalk.dim(
      'Nado interactive shell. Type "help" for commands, "exit" to quit.',
    ),
  );
  rl.prompt();

  for await (const line of rl) {
    const trimmed = line.trim();

    if (!trimmed) {
      rl.prompt();
      continue;
    }

    if (trimmed === 'exit' || trimmed === 'quit') {
      break;
    }

    if (trimmed === 'clear') {
      console.clear();
      rl.prompt();
      continue;
    }

    if (trimmed === 'shell') {
      console.log(chalk.yellow('Already in shell mode.'));
      rl.prompt();
      continue;
    }

    if (trimmed === 'help') {
      program.outputHelp();
      rl.prompt();
      continue;
    }

    const args = splitArgs(trimmed);

    try {
      await program.parseAsync(args, { from: 'user' });
    } catch (err) {
      if (err instanceof CommanderError) {
        // Commander already printed help, validation, or version info
      } else if (err instanceof Error) {
        console.error(chalk.red(`Error: ${err.message}`));
      }
    }

    process.exitCode = 0;
    rl.prompt();
  }

  setSharedReadline(null);
  saveHistory(rl);
  rl.close();
  console.log(chalk.dim('\nBye!'));
}

function applyExitOverride(cmd: Command): void {
  cmd.exitOverride();
  for (const sub of cmd.commands) {
    applyExitOverride(sub);
  }
}

function buildCompletions(cmd: Command, prefix = ''): string[] {
  const results: string[] = [];
  for (const sub of cmd.commands) {
    if (sub.name() === 'shell') continue;
    const full = prefix ? `${prefix} ${sub.name()}` : sub.name();
    results.push(full);
    results.push(...buildCompletions(sub, full));
  }
  return results;
}

function splitArgs(line: string): string[] {
  const matches = line.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g);
  if (!matches) return [];
  return matches.map((m) => {
    if (
      (m.startsWith('"') && m.endsWith('"')) ||
      (m.startsWith("'") && m.endsWith("'"))
    ) {
      return m.slice(1, -1);
    }
    return m;
  });
}

function loadHistory(): string[] {
  try {
    const content = fs.readFileSync(HISTORY_FILE, 'utf-8');
    return filterPersistableHistory(content.trim().split('\n').filter(Boolean)).reverse();
  } catch {
    return [];
  }
}

export function filterPersistableHistory(history: string[]): string[] {
  return history.filter(
    (entry) =>
      !SENSITIVE_HISTORY_PATTERNS.some((pattern) => pattern.test(entry)),
  );
}

function saveHistory(rl: readline.Interface): void {
  try {
    ensureConfigDir();
    const history = (rl as unknown as { history: string[] }).history ?? [];
    const lines = filterPersistableHistory(history.slice(0, MAX_HISTORY)).reverse();
    fs.writeFileSync(HISTORY_FILE, lines.join('\n') + '\n', {
      encoding: 'utf-8',
      mode: 0o600,
    });
    // chmod also protects an existing history file that was created with weaker permissions.
    fs.chmodSync(HISTORY_FILE, 0o600);
  } catch {
    // Silently ignore history save errors
  }
}

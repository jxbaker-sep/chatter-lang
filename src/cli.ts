import * as fs from 'fs';
import { loadProgram } from './moduleLoader';
import { VM } from './vm';
import { formatError, formatWarning } from './errors';

const USAGE = 'Usage: chatter [--no-warn] <filepath> [arg1 arg2 ...]';

export function run(args: string[]): number {
  // Options come before the file path; everything after it is passed to the
  // script untouched (so `chatter f.chatter --no-warn` gives the script that arg).
  let showWarnings = true;
  let i = 0;
  for (; i < args.length && args[i].startsWith('--'); i++) {
    if (args[i] === '--no-warn') {
      showWarnings = false;
    } else {
      console.error(`Unknown option: ${args[i]}`);
      console.error(USAGE);
      return 1;
    }
  }
  if (i >= args.length) {
    console.error(USAGE);
    return 1;
  }
  const filepath = args[i];
  const scriptArgs = args.slice(i + 1);
  if (!fs.existsSync(filepath)) {
    console.error(`File does not exist: ${filepath}`);
    return 1;
  }

  let source = '';
  try {
    source = fs.readFileSync(filepath, 'utf8');
    const program = loadProgram(filepath, { args: scriptArgs });
    for (const w of showWarnings ? program.warnings ?? [] : []) {
      process.stderr.write(formatWarning(w, source, filepath) + '\n\n');
    }
    const vm = new VM(program);
    vm.run();
    if (process.env.CHATTER_PROFILE) vm.dumpOpProfile();
    return 0;
  } catch (e) {
    if (e instanceof Error) {
      console.error(formatError(e, source, filepath));
    } else {
      console.error(String(e));
    }
    return 1;
  }
}
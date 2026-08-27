import { createProgram } from './cli.js';
import { formatError } from './utils/errors.js';

const program = createProgram();

program
  .parseAsync(process.argv)
  .then(() => {
    process.exit(process.exitCode ?? 0);
  })
  .catch((err: unknown) => {
    const message = formatError(err);
    if (message) {
      console.error(message);
    }
    process.exit(1);
  });

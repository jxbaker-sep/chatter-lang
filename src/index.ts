#!/usr/bin/env node
import { run } from './cli';

// The VM runs synchronously and never yields to the event loop, so Node's
// default asynchronous pipe writes would queue every `say` in memory once the
// pipe fills, and output would stall until the program ended. Make stdout and
// stderr blocking so a slow reader simply applies backpressure.
for (const stream of [process.stdout, process.stderr]) {
  (stream as unknown as { _handle?: { setBlocking?: (b: boolean) => void } })
    ._handle?.setBlocking?.(true);
}

// Set exitCode rather than calling process.exit(), which would drop any
// output still queued.
process.exitCode = run(process.argv.slice(2));

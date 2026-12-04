#!/usr/bin/env node
import { run } from './cli';

// Set exitCode rather than calling process.exit(): writes to a pipe are
// asynchronous in Node, and process.exit() would drop any output still queued
// (e.g. everything past the 64 KB pipe buffer when the reader is slow).
process.exitCode = run(process.argv.slice(2));

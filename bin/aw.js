#!/usr/bin/env node
import { main } from '../src/cli.js';

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(`aw: ${error.message}`);
  if (process.env.AW_DEBUG) console.error(error.stack);
  process.exitCode = 1;
}

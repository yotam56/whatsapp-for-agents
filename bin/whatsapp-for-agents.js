#!/usr/bin/env -S node --
// node:sqlite prints an ExperimentalWarning on stderr, which must carry only JSON. Drop that one
// warning (others pass through), then load the CLI.
const emitWarning = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
  const text = typeof warning === 'string' ? warning : warning?.message ?? '';
  if (/SQLite/i.test(text) && /experimental/i.test(text)) return;
  return emitWarning.call(process, warning, ...rest);
};

const { runCli } = await import('../src/cli.js');
process.exitCode = await runCli({ argv: process.argv.slice(2), env: process.env, stdin: process.stdin });

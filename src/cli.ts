#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { formatLoadReport, loadTest, type LoadEngine } from './loadTest.js';
import { nativeEngine } from './nativeEngine.js';

const USAGE = `Usage: ev-charging-simulator <command>

  load <load-test.json>   let many chargers use a CSMS, and measure how it responds
      --engine=<name>     native: the program in Rust, for many chargers or a small computer (default)
                          node: also checks the CSMS against OCPP 1.6
      --json              print the report as JSON
  start                   start the simulator as a server, with evse-config.json from this folder

Only use a load test on a test environment that is meant for this.
`;

/** 0 when passed, 1 when not, 2 when it could not run. */
async function main(): Promise<number | undefined> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { engine: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  });
  const [command, file, ...rest] = positionals;
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (command === 'start' && !file) {
    await import('./index.js');
    return undefined; // keeps running
  }
  if (command !== 'load' || !file || rest.length > 0) throw new Error(USAGE);

  let engine = values.engine;
  if (engine === undefined) {
    engine = nativeEngine() ? 'native' : 'node';
    if (engine === 'node') process.stderr.write(`No native engine for ${process.platform}-${process.arch}, so this uses Node.js\n`);
  }
  if (engine !== 'node' && engine !== 'native') throw new Error(`Unknown engine "${engine}". Use native or node`);
  const report = await loadTest(file, { engine: engine as LoadEngine, progress: true });
  process.stdout.write(`${values.json ? JSON.stringify(report, null, 2) : formatLoadReport(report)}\n`);
  return report.passed ? 0 : 1;
}

main().then(
  code => { if (code !== undefined) process.exitCode = code; },
  error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  },
);

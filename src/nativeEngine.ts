import { spawn } from 'node:child_process';
import { accessSync, chmodSync, constants, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LoadReport, LoadTestConfig } from './loadTest.js';

const ROOT = fileURLToPath(new URL('../native/bin', import.meta.url));

/** Where the program for this computer is, or undefined when the package has none for it. */
export function nativeEngine(): string | undefined {
  const windows = process.platform === 'win32';
  const file = join(ROOT, `${process.platform}-${process.arch}`, windows ? 'ocpp-load.exe' : 'ocpp-load');
  if (!existsSync(file)) return undefined;
  if (!windows) {
    // Some tools lose the permission to execute when they unpack or copy a package
    try { accessSync(file, constants.X_OK); } catch { chmodSync(file, 0o755); }
  }
  return file;
}

/** Runs a load test with the program in Rust. Shows its progress when `progress` is true. */
export async function runNative(source: string | LoadTestConfig, { progress = false } = {}): Promise<LoadReport> {
  const program = nativeEngine();
  if (!program) {
    throw new Error(`There is no native engine for ${process.platform}-${process.arch}. Use the engine "node", or build it with "npm run build:native" in the repository`);
  }
  if (typeof source !== 'string' && source.scenario) throw new Error('A scenario only works with the engine "node"');

  const child = spawn(program, [typeof source === 'string' ? source : '-', '--json'], { windowsHide: true });
  const output: Buffer[] = [];
  let problem = '';
  child.stdout.on('data', chunk => output.push(chunk));
  child.stderr.on('data', chunk => {
    if (progress) process.stderr.write(chunk);
    problem = (problem + chunk).slice(-2_000);
  });
  child.stdin.on('error', () => {}); // it may stop before it has read everything
  child.stdin.end(typeof source === 'string' ? '' : JSON.stringify(source));
  const stop = () => child.kill();
  process.once('exit', stop);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    // 0 is passed and 1 is not passed: both have a report
    if (code !== 0 && code !== 1) throw new Error(problem.trim() || `The native engine stopped with code ${code}`);
    return JSON.parse(Buffer.concat(output).toString('utf8')) as LoadReport;
  } finally {
    process.off('exit', stop);
  }
}

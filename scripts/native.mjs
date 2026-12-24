// node scripts/native.mjs build   builds the Rust program for this computer
// node scripts/native.mjs check   makes sure that the package has it for every platform
import { execFileSync, execSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const native = join(dirname(fileURLToPath(import.meta.url)), '..', 'native');
const nameFor = platform => (platform.startsWith('win32') ? 'ocpp-load.exe' : 'ocpp-load');
/** The first bytes of a program, and for Linux the processor at byte 18. */
const PLATFORMS = {
  'win32-x64': ['4d5a'],
  'darwin-x64': ['cffaedfe07000001'],
  'darwin-arm64': ['cffaedfe0c000001'],
  'linux-x64': ['7f454c46', '3e00'],
  'linux-arm64': ['7f454c46', 'b700'],
  'linux-arm': ['7f454c46', '2800'],
};

if (process.argv[2] === 'build') {
  // Otherwise the program contains the folders of whoever built it, and with that their name
  const flags = [[homedir(), '~'], [native, 'native']].map(([from, to]) => `--remap-path-prefix=${from}=${to}`);
  const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') };
  execFileSync('cargo', ['build', '--release', '--locked'], { cwd: native, stdio: 'inherit', env });
  const platform = `${process.platform}-${process.arch}`;
  const target = join(native, 'bin', platform, nameFor(platform));
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(join(native, 'target', 'release', nameFor(platform)), target);
  chmodSync(target, 0o755);
  console.log(`Built ${target}`);
} else if (process.argv[2] === 'check') {
  // What npm really puts in the package, and not only what is in the folder
  const [{ files }] = JSON.parse(execSync('npm pack --dry-run --json --ignore-scripts', { cwd: join(native, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  const packed = new Set(files.map(file => file.path));
  const wrong = Object.entries(PLATFORMS).filter(([platform, [start, processor]]) => {
    if (!packed.has(`native/bin/${platform}/${nameFor(platform)}`)) return true;
    try {
      const program = readFileSync(join(native, 'bin', platform, nameFor(platform)));
      return !program.toString('hex', 0, 8).startsWith(start) || (processor && program.toString('hex', 18, 20) !== processor);
    } catch {
      return true;
    }
  });
  if (wrong.length > 0) {
    console.error(`The package has no valid program for: ${wrong.map(([platform]) => platform).join(', ')}\nThe release workflow on GitHub builds all of them.`);
    process.exit(1);
  }
} else {
  console.error('Usage: node scripts/native.mjs <build|check>');
  process.exit(2);
}

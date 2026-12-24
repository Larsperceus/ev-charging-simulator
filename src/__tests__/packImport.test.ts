import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execSync } from 'node:child_process';

const hasDist = fs.existsSync(path.join(process.cwd(), 'dist', 'public.js'));

describe('npm package tarball integration', () => {
  it.skipIf(!hasDist)('can generate package tarball and import it', async () => {
    const cwd = process.cwd();
    const tarball = execSync('npm pack --pack-destination . --silent', { cwd })
      .toString().trim();

    const tarballPath = path.join(cwd, tarball);
    expect(fs.existsSync(tarballPath)).toBe(true);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-charge-sim-'));
    execSync(`npm install --no-save --prefer-offline --no-audit --no-fund "${tarballPath}"`, { cwd: tmpDir, stdio: 'pipe' });

    const imported = await import(pathToFileURL(path.join(tmpDir, 'node_modules', 'ev-charging-simulator', 'dist', 'public.js')).href);
    expect(typeof imported.Charger).toBe('function');
    expect(typeof imported.createChargers).toBe('function');
    expect(typeof imported.loadChargersFromConfig).toBe('function');
    expect(imported.ConnectorState.Charging).toBe('Charging');

    // From another directory, as a user of the package would
    fs.writeFileSync(path.join(tmpDir, 'brand.mjs'), `
      import { loadChargersFromConfig } from 'ev-charging-simulator';
      const [charger] = await loadChargersFromConfig([{ evseId: 'A', brand: 'alfen' }]);
      process.stdout.write('brand=' + charger.brandProfile?.name);
    `);
    expect(execSync('node brand.mjs', { cwd: tmpDir }).toString()).toContain('brand=alfen');

    // Playwright loads tests with require() in a project without "type": "module"
    fs.writeFileSync(path.join(tmpDir, 'plain.cjs'), `
      const { poolFixture } = require('ev-charging-simulator');
      process.stdout.write('fixture=' + typeof poolFixture);
    `);
    expect(execSync('node plain.cjs', { cwd: tmpDir }).toString()).toContain('fixture=function');
  }, 60_000); // installs the dependencies
});

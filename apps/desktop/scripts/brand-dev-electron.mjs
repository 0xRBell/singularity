#!/usr/bin/env node
/**
 * Brand the dev Electron.app bundle with productName (macOS only).
 *
 * macOS shows the Dock tooltip and ⌘-Tab label from the .app bundle name
 * before any JS runs; app.setName() cannot override it in dev. Packaged builds
 * already use electron-builder productName — this puts the dev bundle in the
 * same shape. Never blocks the desktop run (warns and exits 0 on failure).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(__dirname, '..');

const NAME_KEYS = ['CFBundleDisplayName', 'CFBundleName'];

function warn(message) {
  console.warn(`[brand-dev-electron] ${message}`);
}

function resolveElectronPackage() {
  const require = createRequire(join(desktopRoot, 'package.json'));
  return dirname(require.resolve('electron/package.json'));
}

function readPlistString(plistPath, key) {
  try {
    return execFileSync('plutil', ['-extract', key, 'raw', '-o', '-', plistPath], {
      encoding: 'utf8',
    }).trim();
  } catch {
    return null;
  }
}

function writePlistString(plistPath, key, value) {
  execFileSync('plutil', ['-replace', key, '-string', value, plistPath], {
    stdio: 'pipe',
  });
}

function ensureBundleName(pkgDir, productName) {
  const distDir = join(pkgDir, 'dist');
  const pathFile = join(pkgDir, 'path.txt');
  if (!existsSync(pathFile)) {
    warn(`No ${pathFile} — leaving the dev bundle alone.`);
    return null;
  }

  const relative = readFileSync(pathFile, 'utf8').trim();
  const segments = relative.split('/');
  const currentName = segments[0];
  const desiredName = `${productName}.app`;
  if (!currentName.endsWith('.app')) {
    warn(`Unexpected path.txt entry "${relative}" — leaving the bundle alone.`);
    return null;
  }

  const desiredDir = join(distDir, desiredName);
  if (currentName === desiredName && existsSync(desiredDir)) {
    return { appDir: desiredDir, renamed: false };
  }

  const currentDir = join(distDir, currentName);
  let renamed = false;
  if (existsSync(currentDir) && currentDir !== desiredDir) {
    if (existsSync(desiredDir)) {
      warn(`Both ${currentName} and ${desiredName} exist — using the latter.`);
    } else {
      renameSync(currentDir, desiredDir);
      renamed = true;
    }
  } else if (!existsSync(desiredDir)) {
    warn(`No Electron bundle under ${distDir} — leaving the dev bundle alone.`);
    return null;
  }

  segments[0] = desiredName;
  try {
    writeFileSync(pathFile, segments.join('/'));
  } catch (err) {
    if (existsSync(desiredDir) && !existsSync(currentDir)) {
      try {
        renameSync(desiredDir, currentDir);
      } catch {
        warn(`Could not roll back the bundle rename in ${distDir}.`);
      }
    }
    warn(`Could not update ${pathFile}: ${err.message}`);
    return null;
  }

  return { appDir: desiredDir, renamed };
}

function main() {
  if (process.platform !== 'darwin') return;

  const manifestPath = join(desktopRoot, 'package.json');
  let productName;
  try {
    productName = JSON.parse(readFileSync(manifestPath, 'utf8')).productName;
  } catch (err) {
    warn(`Could not read ${manifestPath}: ${err.message}`);
    return;
  }
  if (!productName) {
    warn(`No productName in ${manifestPath} — leaving the dev bundle alone.`);
    return;
  }
  if (productName.includes('/')) {
    warn(`productName "${productName}" cannot be used as a bundle name.`);
    return;
  }

  let pkgDir;
  try {
    pkgDir = resolveElectronPackage();
  } catch (err) {
    warn(`Could not resolve the electron package: ${err.message}`);
    return;
  }

  let bundle;
  try {
    bundle = ensureBundleName(pkgDir, productName);
  } catch (err) {
    warn(`Could not rename the dev bundle: ${err.message}`);
    return;
  }
  if (!bundle) return;

  const plistPath = join(bundle.appDir, 'Contents', 'Info.plist');
  if (!existsSync(plistPath)) {
    warn(`No Info.plist at ${plistPath} — leaving the plist alone.`);
    return;
  }

  const stale = NAME_KEYS.filter((key) => readPlistString(plistPath, key) !== productName);

  try {
    for (const key of stale) writePlistString(plistPath, key, productName);
  } catch (err) {
    warn(`Could not patch ${plistPath}: ${err.message}`);
    return;
  }

  if (bundle.renamed || stale.length > 0) {
    console.log(`[brand-dev-electron] Dev Electron bundle now identifies as "${productName}".`);
  }
}

main();

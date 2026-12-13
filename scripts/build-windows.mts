import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// Windows gives executables the integrity label inherited from their output
// directory. REA can be Low-labelled; its EXEs then cannot create normal TEMP
// files. Build user-facing releases in a normal per-user directory instead.
export function releaseDirectory(env: NodeJS.ProcessEnv, version: string) {
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) throw Error('Invalid Windows release version');
  if (env.MUSE_RELEASE_DIR) {
    if (!path.isAbsolute(env.MUSE_RELEASE_DIR)) throw Error('MUSE_RELEASE_DIR must be an absolute Windows directory');
    return path.resolve(env.MUSE_RELEASE_DIR);
  }
  if (!env.LOCALAPPDATA || !path.isAbsolute(env.LOCALAPPDATA)) throw Error('LOCALAPPDATA must identify an absolute Windows user directory');
  return path.join(env.LOCALAPPDATA, 'MuseAgent', 'releases', version);
}

export function toolOptions(options: Record<string, any> = {}, env = process.env) {
  // The NSIS uninstaller generator supplies __COMPAT_LAYER as a partial env.
  // Preserve TEMP/SystemRoot/PATH as a normal child process would inherit.
  return options.env ? { ...options, env: { ...env, ...options.env } } : options;
}

// Azure Trusted Signing (docs/code-signing.md). Signing runs only when every
// value is present; a partial set stops the build instead of quietly
// shipping an unsigned release that was meant to be signed.
const SIGN_VARS = ['MUSE_SIGN_ENDPOINT', 'MUSE_SIGN_ACCOUNT', 'MUSE_SIGN_PROFILE', 'MUSE_SIGN_PUBLISHER', 'AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET'];
export function signingArgs(env: NodeJS.ProcessEnv) {
  const set = SIGN_VARS.filter(k => env[k] && String(env[k]).trim());
  if (!set.length) return [];
  if (set.length !== SIGN_VARS.length) {
    throw Error(`Code signing is half configured. Missing: ${SIGN_VARS.filter(k => !set.includes(k)).join(', ')}`);
  }
  return [
    `--config.win.azureSignOptions.endpoint=${env.MUSE_SIGN_ENDPOINT}`,
    `--config.win.azureSignOptions.codeSigningAccountName=${env.MUSE_SIGN_ACCOUNT}`,
    `--config.win.azureSignOptions.certificateProfileName=${env.MUSE_SIGN_PROFILE}`,
    `--config.win.azureSignOptions.publisherName=${env.MUSE_SIGN_PUBLISHER}`,
  ];
}

export function main(args: string[]) {
  if (process.platform !== 'win32') throw Error('Run Windows release packaging on Windows');
  const require = createRequire(import.meta.url);
  const root = path.resolve(import.meta.dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const output = releaseDirectory(process.env, pkg.version);
  fs.mkdirSync(output, { recursive: true });
  const { WineVmManager } = require('app-builder-lib/out/vm/WineVm');
  const original = WineVmManager.prototype.execWine;
  WineVmManager.prototype.execWine = function(request: any) {
    return original.call(this, { ...request, options: toolOptions(request.options) });
  };
  console.log(`Windows release output: ${output}`);
  const electronDist = path.dirname(require('electron'));
  process.chdir(root);
  const signing = signingArgs(process.env);
  console.log(signing.length ? `Signing with Azure Trusted Signing as ${process.env.MUSE_SIGN_PUBLISHER}` : 'Unsigned build: Windows will show a SmartScreen warning (see docs/code-signing.md)');
  process.argv = [process.execPath, require.resolve('electron-builder/cli.js'), ...args, ...signing, `--config.directories.output=${output}`, `--config.electronDist=${electronDist}`];
  require('electron-builder/cli.js');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));

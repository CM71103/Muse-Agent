import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { releaseDirectory } from './build-windows.mts';

// Publishes the Windows build from `npm run dist` as a GitHub release.
// Installed copies poll latest.yml on that release; the blockmap lets them
// download only the changed blocks. Without both files the in-app Update
// button never appears, so a release missing either one is refused.
const root = path.resolve(import.meta.dirname, '..');

export function releaseFiles(directory: string, version: string) {
  const names = [`Muse-Agent-Setup-${version}.exe`, `Muse-Agent-Setup-${version}.exe.blockmap`, 'latest.yml', `MuseAgent-${version}-portable.exe`];
  const files = names.map(name => path.join(directory, name));
  const missing = files.filter(file => !fs.existsSync(file));
  if (missing.length) throw Error(`Run npm run dist first. Missing: ${missing.map(f => path.basename(f)).join(', ')}`);
  const feed = fs.readFileSync(path.join(directory, 'latest.yml'), 'utf8');
  if (!new RegExp(`^version: ${version.replaceAll('.', '\\.')}$`, 'm').test(feed)) throw Error(`latest.yml does not describe version ${version}`);
  return files;
}

function gh(args: string[], quiet = false) {
  const res = spawnSync('gh', args, { cwd: root, encoding: 'utf8', stdio: quiet ? 'pipe' : 'inherit' });
  if (res.error) throw Error('GitHub CLI (gh) is required: https://cli.github.com');
  return res;
}

export function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const target = pkg.build.publish[0];
  const repo = `${target.owner}/${target.repo}`;
  const tag = `v${pkg.version}`;
  const files = releaseFiles(releaseDirectory(process.env, pkg.version), pkg.version);
  if (gh(['release', 'view', tag, '-R', repo], true).status === 0) {
    throw Error(`${tag} is already released. Raise "version" in package.json, run npm run release again.`);
  }
  // Draft first: a draft has no tag yet, so the tag-triggered workflow only
  // starts once every file (latest.yml included) is attached, and skips.
  const draft = gh(['release', 'create', tag, ...files, '-R', repo, '--title', tag, '--generate-notes', '--draft']);
  if (draft.status !== 0) process.exit(draft.status || 1);
  const res = gh(['release', 'edit', tag, '-R', repo, '--draft=false', '--latest']);
  if (res.status !== 0) process.exit(res.status || 1);
  console.log(`Published ${tag}. Installed copies show the Update button within 6 hours, or at their next start.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { chmod, cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(scriptDir, '..');
const defaultOutputRootRelative = path.join('dist', 'lite-artifacts');
const publishedPackageName = '@cchistory/lite';
const artifactStem = 'cchistory-lite';
// npm provenance requires the artifact's repository field to match the
// publishing repository; the root package.json is the source of truth.
const defaultRepository = {
  type: 'git',
  url: 'git+https://github.com/aaaAlexanderaaa/cchistory-lite.git',
};
const defaultHomepage = 'https://github.com/aaaAlexanderaaa/cchistory-lite#readme';
const defaultBugs = 'https://github.com/aaaAlexanderaaa/cchistory-lite/issues';
const appPackages = [
  { sourceDir: path.join('apps', 'lite-cli'), artifactDir: path.join('apps', 'lite-cli') },
  { sourceDir: path.join('apps', 'lite-tui'), artifactDir: path.join('apps', 'lite-tui') },
];
const vendoredPackages = [
  { sourceDir: path.join('packages', 'domain'), packageName: '@cchistory/domain' },
  { sourceDir: path.join('packages', 'canonical'), packageName: '@cchistory/canonical' },
  { sourceDir: path.join('packages', 'source-adapters'), packageName: '@cchistory/source-adapters' },
  { sourceDir: path.join('packages', 'live-runtime'), packageName: '@cchistory/live-runtime' },
];

export async function buildLiteArtifact(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? defaultRepoRoot);
  const outputRoot = path.resolve(options.outputRoot ?? path.join(repoRoot, defaultOutputRootRelative));
  const skipBuild = options.skipBuild ?? false;
  const createTarball = options.createTarball ?? true;
  const versionOverride = options.versionOverride;
  const tarCommand = options.tarCommand ?? 'tar';
  const rootPackage = await readJson(path.join(repoRoot, 'package.json'));
  const cliPackage = await readJson(path.join(repoRoot, 'apps', 'lite-cli', 'package.json'));
  const tuiPackage = await readJson(path.join(repoRoot, 'apps', 'lite-tui', 'package.json'));
  if (cliPackage.version !== tuiPackage.version && !versionOverride) {
    throw new Error(`Lite CLI/TUI versions differ: ${cliPackage.version} vs ${tuiPackage.version}.`);
  }
  const version = versionOverride ?? cliPackage.version;
  const artifactName = `${artifactStem}-${version}`;
  const artifactDir = path.join(outputRoot, artifactName);
  const tarballPath = path.join(outputRoot, `${artifactName}.tgz`);

  if (!skipBuild) {
    await runCommand({
      cwd: repoRoot,
      cmd: 'pnpm',
      args: ['--filter', '@cchistory/lite-cli', 'build'],
    });
    await runCommand({
      cwd: repoRoot,
      cmd: 'pnpm',
      args: ['--filter', '@cchistory/lite-tui', 'build'],
    });
  }

  for (const appPackage of appPackages) {
    await ensureDirectory(path.join(repoRoot, appPackage.sourceDir, 'dist'));
  }
  for (const vendoredPackage of vendoredPackages) {
    await ensureDirectory(path.join(repoRoot, vendoredPackage.sourceDir, 'dist'));
  }

  await mkdir(outputRoot, { recursive: true });
  await rm(artifactDir, { recursive: true, force: true });
  await rm(tarballPath, { force: true });
  await mkdir(path.join(artifactDir, 'bin'), { recursive: true });
  await mkdir(path.join(artifactDir, 'node_modules', '@cchistory'), { recursive: true });
  await cp(path.join(repoRoot, 'schemas'), path.join(artifactDir, 'schemas'), { recursive: true });
  // The agent command resolves docs/skills relative to the package root, so
  // the artifact must carry the guide (not docs/design or docs/plans) and the
  // agent skill alongside the binaries.
  await cp(path.join(repoRoot, 'docs', 'guide'), path.join(artifactDir, 'docs', 'guide'), { recursive: true });
  await cp(path.join(repoRoot, 'skills'), path.join(artifactDir, 'skills'), { recursive: true });

  for (const appPackage of appPackages) {
    const target = path.join(artifactDir, appPackage.artifactDir, 'dist');
    await mkdir(path.dirname(target), { recursive: true });
    await cp(path.join(repoRoot, appPackage.sourceDir, 'dist'), target, { recursive: true });
  }
  const includedPackages = [];
  for (const vendoredPackage of vendoredPackages) {
    includedPackages.push(await copyVendoredPackage(repoRoot, artifactDir, vendoredPackage));
  }
  const external = new Map();
  const copyExternal = async (name, parentDir) => {
    const require = createRequire(path.join(parentDir, 'package.json'));
    const manifestPath = require.resolve(`${name}/package.json`);
    const manifest = await readJson(manifestPath);
    const previous = external.get(name);
    if (previous) {
      if (previous.version !== manifest.version) throw new Error(`Conflicting artifact dependency versions for ${name}.`);
      return;
    }
    const sourceDir = path.dirname(manifestPath);
    const targetDir = path.join(artifactDir, 'node_modules', ...name.split('/'));
    const entry = { package_name: name, version: manifest.version, relative_path: path.relative(artifactDir, targetDir) };
    external.set(name, entry);
    // Copy the published files, including licenses, but never workspace/pnpm links.
    await cp(sourceDir, targetDir, { recursive: true, filter: file => file === sourceDir || !path.relative(sourceDir, file).split(path.sep).includes('node_modules') });
    for (const dependency of Object.keys(manifest.dependencies ?? {})) await copyExternal(dependency, sourceDir);
  };
  for (const pkg of vendoredPackages) {
    const sourceDir = path.join(repoRoot, pkg.sourceDir);
    const manifest = await readJson(path.join(sourceDir, 'package.json'));
    for (const name of Object.keys(manifest.dependencies ?? {})) {
      if (!vendoredPackages.some(p => p.packageName === name)) await copyExternal(name, sourceDir);
    }
  }
  includedPackages.push(...external.values());
  await writeLauncherFiles(artifactDir);

  const vendoredVersions = Object.fromEntries(
    includedPackages.map((entry) => [entry.package_name, entry.version]),
  );
  const artifactPackage = {
    name: publishedPackageName,
    version,
    type: 'module',
    license: cliPackage.license ?? rootPackage.license ?? 'MIT',
    repository: rootPackage.repository ?? defaultRepository,
    homepage: rootPackage.homepage ?? defaultHomepage,
    bugs: rootPackage.bugs ?? defaultBugs,
    description: 'Zero-store, read-only CLI and TUI for local AI coding-agent history across 23 tools, with token/cache auditing, offline HTML reports, and agent SQL recall.',
    keywords: [
      'claude-code',
      'codex',
      'cursor',
      'cline',
      'roo-code',
      'antigravity',
      'gemini-cli',
      'opencode',
      'ai-coding',
      'coding-agent',
      'history',
      'token-usage',
      'tui',
      'cli',
      'cchistory',
    ],
    bin: {
      lite: './bin/cchistory-lite.mjs',
      'cchistory-lite': './bin/cchistory-lite.mjs',
      'cchistory-lite-tui': './bin/cchistory-lite-tui.mjs',
    },
    files: ['bin', 'apps', 'schemas', 'docs', 'skills', 'INSTALL.md', 'README.md', 'LICENSE'],
    dependencies: vendoredVersions,
    bundleDependencies: includedPackages.map((entry) => entry.package_name),
    engines: { node: rootPackage.engines?.node ?? '>=22' },
    publishConfig: { access: 'public' },
  };
  await writeFile(path.join(artifactDir, 'package.json'), `${JSON.stringify(artifactPackage, null, 2)}\n`, 'utf8');
  await writeFile(
    path.join(artifactDir, 'INSTALL.md'),
    [
      '# Standalone CC History Lite Artifact',
      '',
      `Version: ${version}`,
      '',
      'Install from npm: `npx @cchistory/lite --help` or `npm install -g @cchistory/lite`.',
      '',
      'This directory is a self-contained Lite release closure. It carries both',
      'Lite binaries and every private workspace package required at runtime.',
      'It does not require a CCHistory repository checkout or pnpm workspace links.',
      '',
      '- POSIX: run `./bin/cchistory-lite --help` or `./bin/cchistory-lite-tui --help`.',
      '- Windows: run `bin\\cchistory-lite.cmd --help` or `bin\\cchistory-lite-tui.cmd --help`.',
      '- Upgrade by atomically replacing the extracted artifact directory.',
      '',
    ].join('\n'),
    'utf8',
  );
  await cp(path.join(repoRoot, 'LICENSE'), path.join(artifactDir, 'LICENSE'));
  await writeFile(
    path.join(artifactDir, 'README.md'),
    [
      '# @cchistory/lite',
      '',
      'Zero-store, read-only CLI and TUI that reads local AI coding-agent history',
      'in place.',
      '',
      'Requirements: Node.js >= 22.',
      '',
      '```bash',
      'npx @cchistory/lite --help',
      'npm install -g @cchistory/lite',
      'cchistory-lite sources',
      'cchistory-lite-tui',
      'cchistory-lite stats --calendar --since year',
      'cchistory-lite report annual-report.html   # offline HTML briefing (zh default; --lang en)',
      '```',
      '',
      'This package scans native history on disk and keeps the snapshot in memory.',
      'It does not create `~/.cchistory`.',
      '',
      'Highlights: interactive browsing & resume in `cchistory-lite-tui`, token/cache',
      'auditing & multi-host `--digest` merging in `stats`, single-file offline HTML',
      'annual/audit reports via `report`, and local agent/MCP config `inventory`.',
      '',
      'The `lite` bin is an alias of `cchistory-lite` so `npx @cchistory/lite` works.',
      'A global install also links `cchistory-lite` and `cchistory-lite-tui`.',
      '',
      'Agents: `cchistory-lite agent` prints the machine-readable contract',
      '(commands, cost model, guardrails); `agent skill` / `agent guide` print',
      'the bundled agent docs.',
      '',
      'Guide: https://github.com/aaaAlexanderaaa/cchistory-lite/blob/main/docs/guide/lite.md',
      'npm: https://www.npmjs.com/package/@cchistory/lite',
      '',
    ].join('\n'),
    'utf8',
  );

  const manifest = {
    kind: 'cchistory-lite-artifact',
    package_name: publishedPackageName,
    version,
    created_at: new Date().toISOString(),
    artifact_dir: artifactDir,
    tarball_path: createTarball ? tarballPath : null,
    node_requirement: artifactPackage.engines.node,
    launchers: {
      cli: 'bin/cchistory-lite',
      tui: 'bin/cchistory-lite-tui',
      windows_cli: 'bin/cchistory-lite.cmd',
      windows_tui: 'bin/cchistory-lite-tui.cmd',
    },
    included_packages: includedPackages,
  };
  await writeFile(path.join(artifactDir, 'artifact-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  if (createTarball) {
    await runCommand({
      cwd: outputRoot,
      cmd: tarCommand,
      args: ['-czf', tarballPath, artifactName],
    });
  }
  return manifest;
}

async function copyVendoredPackage(repoRoot, artifactDir, vendoredPackage) {
  const sourceDir = path.join(repoRoot, vendoredPackage.sourceDir);
  const sourcePackage = await readJson(path.join(sourceDir, 'package.json'));
  const targetDir = path.join(artifactDir, 'node_modules', ...vendoredPackage.packageName.split('/'));
  await mkdir(targetDir, { recursive: true });
  await cp(path.join(sourceDir, 'dist'), path.join(targetDir, 'dist'), { recursive: true });
  const generatedPackage = {
    name: vendoredPackage.packageName,
    version: sourcePackage.version,
    private: true,
    type: sourcePackage.type ?? 'module',
    main: sourcePackage.main ?? './dist/index.js',
    types: sourcePackage.types,
    exports: sourcePackage.exports,
  };
  await writeFile(path.join(targetDir, 'package.json'), `${JSON.stringify(generatedPackage, null, 2)}\n`, 'utf8');
  return {
    package_name: vendoredPackage.packageName,
    version: sourcePackage.version,
    relative_path: path.relative(artifactDir, targetDir),
  };
}

async function writeLauncherFiles(artifactDir) {
  const cliModule = '#!/usr/bin/env node\nimport path from "node:path";\nimport process from "node:process";\nimport { fileURLToPath } from "node:url";\nimport { runWithAdaptiveHeap, settleLauncherExit } from "@cchistory/live-runtime/bootstrap";\nconst binDir = path.dirname(fileURLToPath(import.meta.url));\nprocess.env.PATH = process.env.PATH ? `${binDir}${path.delimiter}${process.env.PATH}` : binDir;\nsettleLauncherExit(runWithAdaptiveHeap(async () => {\n  const { runLiteCli } = await import("../apps/lite-cli/dist/index.js");\n  return runLiteCli(process.argv.slice(2));\n}));\n';
  const tuiModule = '#!/usr/bin/env node\nimport process from "node:process";\nimport { runWithAdaptiveHeap, settleLauncherExit } from "@cchistory/live-runtime/bootstrap";\nsettleLauncherExit(runWithAdaptiveHeap(async () => {\n  const { runLiteTui } = await import("../apps/lite-tui/dist/index.js");\n  return runLiteTui(process.argv.slice(2));\n}));\n';
  const posix = (moduleName) => `#!/usr/bin/env sh\nDIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec node "$DIR/${moduleName}" "$@"\n`;
  const windows = (moduleName) => `@echo off\r\nset SCRIPT_DIR=%~dp0\r\nnode "%SCRIPT_DIR%${moduleName}" %*\r\n`;
  const files = [
    ['cchistory-lite.mjs', cliModule],
    ['cchistory-lite-tui.mjs', tuiModule],
    ['cchistory-lite', posix('cchistory-lite.mjs')],
    ['cchistory-lite-tui', posix('cchistory-lite-tui.mjs')],
    ['cchistory-lite.cmd', windows('cchistory-lite.mjs')],
    ['cchistory-lite-tui.cmd', windows('cchistory-lite-tui.mjs')],
  ];
  for (const [name, content] of files) {
    const target = path.join(artifactDir, 'bin', name);
    await writeFile(target, content, 'utf8');
    if (!name.endsWith('.cmd')) await chmod(target, 0o755);
  }
}

async function ensureDirectory(targetPath) {
  const metadata = await stat(targetPath).catch(() => undefined);
  if (!metadata?.isDirectory()) {
    throw new Error(`Required build output not found: ${targetPath}. Omit --skip-build or build the Lite profile first.`);
  }
}

async function readJson(targetPath) {
  return JSON.parse(await readFile(targetPath, 'utf8'));
}

async function runCommand({ cwd, cmd, args }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: process.env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(' ')} exited with code ${code ?? 'null'}${signal ? ` (${signal})` : ''}`));
    });
  });
}

function parseArgs(argv) {
  const parsed = { outputRoot: undefined, skipBuild: false, createTarball: true, versionOverride: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--output' && argv[index + 1]) parsed.outputRoot = argv[++index];
    else if (argument.startsWith('--output=')) parsed.outputRoot = argument.slice('--output='.length);
    else if (argument === '--skip-build') parsed.skipBuild = true;
    else if (argument === '--no-tarball') parsed.createTarball = false;
    else if (argument === '--version' && argv[index + 1]) parsed.versionOverride = argv[++index];
    else if (argument.startsWith('--version=')) parsed.versionOverride = argument.slice('--version='.length);
    else if (argument === '--help' || argument === '-h') parsed.help = true;
  }
  return parsed;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('usage: pnpm run lite:artifact -- [--output <dir>] [--skip-build] [--no-tarball] [--version <semver>]');
    return;
  }
  const manifest = await buildLiteArtifact({
    outputRoot: args.outputRoot,
    skipBuild: args.skipBuild,
    createTarball: args.createTarball,
    versionOverride: args.versionOverride,
  });
  console.log(`[cchistory] Lite artifact created at ${manifest.artifact_dir}`);
  if (manifest.tarball_path) console.log(`[cchistory] tarball created at ${manifest.tarball_path}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

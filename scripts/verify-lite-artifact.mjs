#!/usr/bin/env node

import { execFile as execFileCallback } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildLiteArtifact } from './build-lite-artifact.mjs';

const execFile = promisify(execFileCallback);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const keepTemp = process.argv.includes('--keep-temp');
const skipBuild = process.argv.includes('--skip-build');

async function main() {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cchistory-lite-artifact-verify-'));
  try {
    const manifest = await buildLiteArtifact({
      repoRoot,
      outputRoot: path.join(tempRoot, 'release'),
      skipBuild,
      createTarball: true,
      versionOverride: '0.0.0-verify',
    });
    const extractRoot = path.join(tempRoot, 'installed');
    await mkdir(extractRoot, { recursive: true });
    await execFile('tar', ['-xzf', manifest.tarball_path, '-C', extractRoot]);
    const installedRoot = path.join(extractRoot, path.basename(manifest.artifact_dir));
    if (path.basename(manifest.artifact_dir) !== `cchistory-lite-${manifest.version}`) {
      throw new Error(`Artifact directory stem is ${path.basename(manifest.artifact_dir)}, expected cchistory-lite-${manifest.version}`);
    }

    await assertNoWorkspaceSpecs(installedRoot);
    const cli = path.join(installedRoot, 'bin', 'cchistory-lite');
    const tui = path.join(installedRoot, 'bin', 'cchistory-lite-tui');
    await assertNodeHeapOwnership([
      path.join(repoRoot, 'apps', 'lite-cli', 'dist', 'bin.js'),
      path.join(repoRoot, 'apps', 'lite-tui', 'dist', 'bin.js'),
      path.join(repoRoot, 'apps', 'lite-cli', 'dist', 'index.js'),
      path.join(repoRoot, 'apps', 'lite-tui', 'dist', 'index.js'),
      `${cli}.mjs`, `${tui}.mjs`,
    ], [cli, tui], tempRoot);
    await assertShippedAgentSkill(cli, installedRoot);
    const expectedVersion = JSON.parse(
      await readFile(path.join(repoRoot, 'apps', 'lite-cli', 'package.json'), 'utf8'),
    ).version;
    const version = await execFile(cli, ['--version'], { cwd: extractRoot });
    if (version.stdout.trim() !== expectedVersion) {
      throw new Error(`Unexpected installed Lite version: ${version.stdout.trim()} (expected ${expectedVersion})`);
    }
    const tuiHelp = await execFile(tui, ['--help'], { cwd: extractRoot });
    if (!/CC History Lite TUI/u.test(tuiHelp.stdout)) throw new Error('Installed Lite TUI help was unavailable.');
    // Both binaries bake their version as a literal. Catch the two drifting apart
    // here rather than shipping an artifact whose halves disagree.
    const tuiReportedVersion = tuiHelp.stdout.match(/CC History Lite TUI\s+(\S+)/u)?.[1];
    if (tuiReportedVersion !== expectedVersion) {
      throw new Error(`Installed Lite TUI reports version ${tuiReportedVersion} but the CLI reports ${expectedVersion}.`);
    }

    const fixtureRoot = path.join(repoRoot, 'mock_data', '.codex', 'sessions');
    const launchedTui = await execFile(
      cli,
      ['tui', '--source-root', `codex=${fixtureRoot}`, '--source', 'codex', '--safe', '--limit-files', '1'],
      { cwd: extractRoot, maxBuffer: 8 * 1024 * 1024 },
    );
    if (!/CC History Lite TUI/u.test(launchedTui.stdout) || !/Ephemeral live snapshot/u.test(launchedTui.stdout)) {
      throw new Error(`Installed Lite CLI could not launch the sibling TUI: ${launchedTui.stdout}`);
    }
    const search = await execFile(
      cli,
      ['search', 'mock', '--source-root', `codex=${fixtureRoot}`, '--source', 'codex', '--safe', '--json', '--no-dir'],
      { cwd: extractRoot, maxBuffer: 8 * 1024 * 1024 },
    );
    const payload = JSON.parse(search.stdout);
    if (
      payload.schema !== 'cchistory-lite/v2'
      || payload.kind !== 'search'
      || payload.unit !== 'session'
      || payload.total < 1
      || payload.shown !== payload.results.length
      || payload.shown > payload.total
    ) {
      throw new Error(`Installed Lite CLI fixture search failed: ${search.stdout}`);
    }
    const schemaNames = [
      'cchistory-lite-v2.schema.json',
      'cchistory-lite-canonical-v1.schema.json',
      'cchistory-lite-query-v2.schema.json',
      'cchistory-lite-query-result-v2.schema.json',
      'cchistory-lite-query-v3.schema.json',
      'cchistory-lite-query-result-v3.schema.json',
      'cchistory-lite-error-v1.schema.json',
      'cchistory-lite-agent-v1.schema.json',
      'cchistory-lite-diagnostic-v1.schema.json',
      'cchistory-lite-source-inventory-v1.schema.json',
      'cchistory-lite-inventory-v1.schema.json',
      'cchistory-lite-merged-projects-v1.schema.json',
      'cchistory-lite-envelope-v1.schema.json',
      'cchistory-lite-usage-digest-v1.schema.json',
      'cchistory-lite-report-v1.schema.json',
    ];
    const shippedSchemas = (await readdir(path.join(installedRoot, 'schemas')))
      .filter((name) => name.endsWith('.schema.json'))
      .sort();
    if (JSON.stringify(shippedSchemas) !== JSON.stringify([...schemaNames].sort())) {
      throw new Error(`Artifact schemas mismatch: got ${JSON.stringify(shippedSchemas)}, expected ${JSON.stringify([...schemaNames].sort())}`);
    }
    for (const schemaName of schemaNames) {
      JSON.parse(await readFile(path.join(installedRoot, 'schemas', schemaName), 'utf8'));
    }
    const sql = await execFile(cli, [
      'query', '--sql', 'SELECT id, title FROM sessions WHERE is_top_level = TRUE AND turn_count > 0 LIMIT $1',
      '--params', '[1]', '--complete', '--source-root', `codex=${fixtureRoot}`, '--source', 'codex', '--safe', '--no-dir',
    ], { cwd: extractRoot, maxBuffer: 8 * 1024 * 1024 });
    const sqlPayload = JSON.parse(sql.stdout);
    if (sqlPayload.schema !== 'cchistory-lite-query-result/v3' || sqlPayload.operations?.[0]?.result?.shown !== 1 || sqlPayload.operations[0].result.total < 1) {
      throw new Error(`Installed SQL parser/executor closure failed: ${sql.stdout}`);
    }
    await assertSelectiveLatest(cli, installedRoot, tempRoot);
    await assertAgentEvidence(cli, tempRoot);
    await assertGrokBotQuery(cli, tempRoot);
    await assertAntigravityQuery(cli, tempRoot);
    const requestPath = path.join(tempRoot, 'query.json');
    await writeFile(requestPath, `${JSON.stringify({
      schema: 'cchistory-lite-query/v2',
      operations: [{ id: 'find', kind: 'search', query: 'mock', limit: 1 }],
    })}\n`, 'utf8');
    const query = await execFile(
      cli,
      ['query', '--request', requestPath, '--source-root', `codex=${fixtureRoot}`, '--source', 'codex', '--safe', '--no-dir'],
      { cwd: extractRoot, maxBuffer: 8 * 1024 * 1024 },
    );
    const queryPayload = JSON.parse(query.stdout);
    if (
      queryPayload.schema !== 'cchistory-lite-query-result/v2'
      || queryPayload.kind !== 'query_result'
      || queryPayload.operations?.[0]?.status !== 'ok'
      || queryPayload.operations[0].result?.total < 1
    ) {
      throw new Error(`Installed Lite CLI fixture query failed: ${query.stdout}`);
    }
    const reportJson = await execFile(
      cli,
      ['report', '--all-time', '--json', '--source-root', `codex=${fixtureRoot}`, '--source', 'codex', '--safe'],
      { cwd: extractRoot, maxBuffer: 8 * 1024 * 1024 },
    );
    const reportPayload = JSON.parse(reportJson.stdout);
    if (reportPayload.schema !== 'cchistory-lite-report/v1' || reportPayload.overview?.total_calls < 1) {
      throw new Error(`Installed Lite CLI fixture report --json failed: ${reportJson.stdout}`);
    }
    const reportHtml = await execFile(
      cli,
      ['report', '-', '--all-time', '--anonymize', '--source-root', `codex=${fixtureRoot}`, '--source', 'codex', '--safe'],
      { cwd: extractRoot, maxBuffer: 8 * 1024 * 1024 },
    );
    if (!reportHtml.stdout.includes('<!doctype html>') || !reportHtml.stdout.includes('cchistory-lite-report/v1')) {
      throw new Error('Installed Lite CLI fixture report HTML export failed.');
    }
    await assertPublishableNpmPackage(installedRoot, tempRoot, expectedVersion);
    console.log('[cchistory] standalone Lite artifact verification passed');
    console.log(`[cchistory] verified binaries: ${cli}, ${tui}`);
  } finally {
    if (keepTemp) console.log(`[cchistory] kept verification directory: ${tempRoot}`);
    else await rm(tempRoot, { recursive: true, force: true });
  }
}

const PUBLISHED_PACKAGE_NAME = '@cchistory/lite';
const BUNDLED_PACKAGES = [
  '@cchistory/domain',
  '@cchistory/canonical',
  '@cchistory/source-adapters',
  '@cchistory/live-runtime',
];

async function assertPublishableNpmPackage(installedRoot, tempRoot, expectedVersion) {
  const artifactPackage = JSON.parse(await readFile(path.join(installedRoot, 'package.json'), 'utf8'));
  if (artifactPackage.name !== PUBLISHED_PACKAGE_NAME) {
    throw new Error(`Artifact package name is ${artifactPackage.name}, expected ${PUBLISHED_PACKAGE_NAME}`);
  }
  if (artifactPackage.bin?.lite !== './bin/cchistory-lite.mjs') {
    throw new Error(`Artifact is missing the lite bin alias: ${JSON.stringify(artifactPackage.bin)}`);
  }
  if (artifactPackage.bin?.['cchistory-lite'] !== './bin/cchistory-lite.mjs') {
    throw new Error(`Artifact is missing the cchistory-lite bin: ${JSON.stringify(artifactPackage.bin)}`);
  }
  if (artifactPackage.bin?.['cchistory-lite-tui'] !== './bin/cchistory-lite-tui.mjs') {
    throw new Error(`Artifact is missing the cchistory-lite-tui bin: ${JSON.stringify(artifactPackage.bin)}`);
  }
  if (artifactPackage.publishConfig?.access !== 'public') {
    throw new Error(`Artifact publishConfig.access is ${artifactPackage.publishConfig?.access}, expected public`);
  }
  const bundled = artifactPackage.bundleDependencies ?? artifactPackage.bundledDependencies;
  for (const packageName of BUNDLED_PACKAGES) {
    if (!Array.isArray(bundled) || !bundled.includes(packageName)) {
      throw new Error(`Artifact bundleDependencies missing ${packageName}: ${JSON.stringify(bundled)}`);
    }
    if (artifactPackage.dependencies?.[packageName] !== expectedVersion && artifactPackage.dependencies?.[packageName] !== artifactPackage.version) {
      // During verify, artifact version is 0.0.0-verify while baked CLI version is the workspace version.
      // Dependency versions must copy the vendored workspace package versions, not a hard-coded 0.4.2.
      if (typeof artifactPackage.dependencies?.[packageName] !== 'string' || artifactPackage.dependencies[packageName].includes('workspace:')) {
        throw new Error(`Artifact dependency ${packageName} is ${artifactPackage.dependencies?.[packageName]}`);
      }
    }
  }

  const packDir = path.join(tempRoot, 'npm-pack');
  await mkdir(packDir, { recursive: true });
  const packed = await execFile('npm', ['pack', '--json', '--pack-destination', packDir], { cwd: installedRoot });
  const packedListing = JSON.parse(packed.stdout);
  const packedFileName = packedListing[0]?.filename ?? packedListing[0]?.id;
  if (!packedFileName) {
    throw new Error(`npm pack did not report a filename: ${packed.stdout}`);
  }
  const packedTarball = path.join(packDir, path.basename(packedFileName));
  const listing = await execFile('tar', ['-tzf', packedTarball]);
  const names = listing.stdout.split('\n');
  const requiredPrefixes = [
    'package/bin/cchistory-lite.mjs',
    'package/apps/lite-cli/dist/',
    'package/apps/lite-tui/dist/',
    'package/schemas/',
    'package/node_modules/@cchistory/domain/',
    'package/node_modules/@cchistory/canonical/',
    'package/node_modules/@cchistory/source-adapters/',
    'package/node_modules/@cchistory/live-runtime/',
    'package/node_modules/pgsql-ast-parser/',
    'package/node_modules/nearley/',
    'package/node_modules/moo/',
    'package/README.md',
    'package/LICENSE',
  ];
  for (const required of requiredPrefixes) {
    if (!names.some((entry) => entry === required || entry.startsWith(required))) {
      throw new Error(`npm pack tarball missing ${required}`);
    }
  }
  const requiredDocFiles = [
    'package/docs/guide/for-agents.md',
    'package/docs/guide/lite.md',
    'package/docs/guide/query.md',
    'package/docs/guide/agent-evidence.md',
    'package/docs/guide/queries/latest-sessions.sql',
    'package/skills/using-cchistory-lite/SKILL.md',
  ];
  for (const required of requiredDocFiles) {
    if (!names.includes(required)) {
      throw new Error(`npm pack tarball missing ${required}`);
    }
  }

  const npmPrefix = path.join(tempRoot, 'npm-prefix');
  await mkdir(npmPrefix, { recursive: true });
  await execFile('npm', ['install', '--prefix', npmPrefix, packedTarball]);
  const npmLite = path.join(npmPrefix, 'node_modules', '.bin', 'lite');
  const npmCli = path.join(npmPrefix, 'node_modules', '.bin', 'cchistory-lite');
  const npmTui = path.join(npmPrefix, 'node_modules', '.bin', 'cchistory-lite-tui');
  await assertNodeHeapOwnership([npmLite, npmCli, npmTui], [npmLite, npmCli, npmTui], tempRoot);
  const help = await execFile(npmLite, ['--help']);
  if (!/cchistory-lite/u.test(help.stdout)) {
    throw new Error(`Prefix-installed lite --help failed: ${help.stdout}`);
  }
  const npmVersion = await execFile(npmCli, ['--version']);
  if (npmVersion.stdout.trim() !== expectedVersion) {
    throw new Error(`Prefix-installed cchistory-lite --version is ${npmVersion.stdout.trim()} (expected ${expectedVersion})`);
  }

  const agent = await execFile(npmCli, ['agent']);
  const agentContract = JSON.parse(agent.stdout);
  if (agentContract.schema !== 'cchistory-lite-agent/v1') {
    throw new Error(`Prefix-installed cchistory-lite agent schema is ${agentContract.schema}, expected cchistory-lite-agent/v1`);
  }
  await assertShippedAgentSkill(npmCli, path.join(npmPrefix, 'node_modules', '@cchistory', 'lite'));

  const fixtureRoot = path.join(repoRoot, 'mock_data', '.codex', 'sessions');
  const sql = await execFile(npmCli, ['query', '--sql', 'SELECT id FROM sessions LIMIT 1', '--source-root', `codex=${fixtureRoot}`, '--source', 'codex', '--no-dir'], { cwd: npmPrefix, maxBuffer: 8 * 1024 * 1024 });
  if (JSON.parse(sql.stdout).operations?.[0]?.result?.shown !== 1) throw new Error('Prefix-installed SQL execution failed.');
  await assertSelectiveLatest(npmCli, path.join(npmPrefix, 'node_modules', '@cchistory', 'lite'), tempRoot);
  await assertAgentEvidence(npmCli, tempRoot);
  await assertGrokBotQuery(npmCli, tempRoot);
  await assertAntigravityQuery(npmCli, tempRoot);

  const launchedTui = await execFile(
    npmCli,
    ['tui', '--source-root', `codex=${fixtureRoot}`, '--source', 'codex', '--safe', '--limit-files', '1'],
    { cwd: npmPrefix, maxBuffer: 8 * 1024 * 1024 },
  );
  if (!/CC History Lite TUI/u.test(launchedTui.stdout) || !/Ephemeral live snapshot/u.test(launchedTui.stdout)) {
    throw new Error(`Prefix-installed CLI could not launch the sibling TUI: ${launchedTui.stdout}`);
  }
}

async function assertAntigravityQuery(cli, tempRoot) {
  const sourceRoot = await mkdtemp(path.join(tempRoot, 'antigravity-'));
  try {
    await cp(path.join(repoRoot, 'mock_data', 'fixtures', 'antigravity-sqlite'), sourceRoot, { recursive: true });
    const fixture = JSON.parse(await readFile(path.join(sourceRoot, 'cases.json'), 'utf8'));
    const query = await execFile(cli, ['query', '--sql', 'SELECT id, total_tokens, is_top_level FROM sessions LIMIT 10',
      '--source', 'antigravity', '--source-root', `antigravity=${sourceRoot}`, '--safe', '--no-dir'],
    { cwd: tempRoot, maxBuffer: 8 * 1024 * 1024 });
    const payload = JSON.parse(query.stdout);
    const rows = payload.operations?.[0]?.result?.rows;
    if (rows?.length !== 3 || rows.find(row => row.id === `sess:antigravity:${fixture.parent_id}`)?.total_tokens !== fixture.parent_tokens
      || rows.find(row => row.id === `sess:antigravity:${fixture.child_id}`)?.is_top_level !== false
      || rows.find(row => row.id === `sess:antigravity:${fixture.assistant_only_id}`)?.total_tokens !== fixture.assistant_only_tokens
      || payload.projection_issues.length || payload.diagnostics.loss_audits.length) {
      throw new Error('Installed Antigravity SQLite history, usage or delegated identity failed.');
    }
    console.log('[cchistory] installed Antigravity SQL reads native-shaped SQLite history and usage');
  } finally { await rm(sourceRoot, { recursive: true, force: true }); }
}

async function assertGrokBotQuery(cli, tempRoot) {
  const sourceRoot = await mkdtemp(path.join(tempRoot, 'grok-bot-'));
  try {
    await cp(path.join(repoRoot, 'mock_data', 'fixtures', 'grok-bot'), sourceRoot, { recursive: true });
    const fixture = JSON.parse(await readFile(path.join(sourceRoot, 'review-cases.json'), 'utf8'));
    const token = fixture.masking.token_prefix + fixture.masking.token_character.repeat(fixture.masking.token_length);
    const padding = fixture.masking.cut_padding_character.repeat(fixture.masking.cut_padding_length);
    await writeFile(path.join(sourceRoot, 'agents', fixture.agent_id, 'profile.json'),
      JSON.stringify({ name: `${padding} ${token} ${fixture.masking.name}` }));
    const query = await execFile(cli, ['query', '--sql', 'SELECT id, title, turn_count FROM sessions LIMIT 10',
      '--source', 'grok_bot', '--source-root', `grok_bot=${sourceRoot}`, '--safe', '--no-dir'],
    { cwd: tempRoot, maxBuffer: 8 * 1024 * 1024 });
    const rows = JSON.parse(query.stdout).operations?.[0]?.result?.rows;
    const fallback = rows?.find(row => row.id === `sess:grok_bot:${fixture.agent_id}`);
    if (rows?.length !== 5 || new Set(rows.map(row => row.id)).size !== 5
        || !fallback?.title?.startsWith(padding) || !fallback.title.includes('Fixture')
        || fallback.turn_count !== 1 || query.stdout.includes(fixture.masking.token_prefix)) {
      throw new Error('Installed Grok Bot store/JSONL projection or canonical title masking failed.');
    }
    console.log('[cchistory] installed Grok Bot SQL reads store/JSONL fixtures with canonical title masking');
  } finally { await rm(sourceRoot, { recursive: true, force: true }); }
}

// Compare actual launchers against bare Node in the same environment. An exit
// preload records every Node process, so an adaptive child cannot go unnoticed.
async function assertNodeHeapOwnership(modules, executables, tempRoot) {
  const traceRoot = await mkdtemp(path.join(tempRoot, 'heap-ownership-'));
  try {
    const preload = path.join(repoRoot, 'mock_data', 'fixtures', 'system-memory', 'launcher-trace.cjs');
    const trace = path.join(traceRoot, 'trace.jsonl');
    const cases = [
      { flags: [], options: '', marker: undefined },
      { flags: [], options: '--max-old-space-size=768', marker: '37' },
      { flags: ['--max-old-space-size=384'], options: '--max-old-space-size=768', marker: undefined },
    ];
    for (const scenario of cases) {
      const env = { ...process.env, TEST_LITE_LAUNCHER_TRACE: trace, TEST_LITE_LAUNCHER_CAPACITY: '32GiB',
        NODE_OPTIONS: `${scenario.options} --require ${JSON.stringify(preload)}`.trim() };
      delete env.CCHISTORY_ADAPTIVE_NODE_MEMORY_MB;
      if (scenario.marker !== undefined) env.CCHISTORY_ADAPTIVE_NODE_MEMORY_MB = scenario.marker;
      const run = async (command, args) => {
        await writeFile(trace, '');
        await execFile(command, args, { cwd: traceRoot, env, timeout: 30_000 });
        const rows = (await readFile(trace, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
        if (rows.length < 1 || rows.length > 2) throw new Error(`Launcher ${command} created ${rows.length} Node processes; expected at most one adaptive child.`);
        return rows;
      };
      const [baseline] = await run(process.execPath, [...scenario.flags, '-e', 'void 0']);
      const check = async (command, args, adaptive) => {
        const launched = await run(command, args);
        const explicit = scenario.flags.length > 0 || scenario.options.length > 0;
        if (launched.some(row => row.adaptiveMarker !== baseline.adaptiveMarker || row.heapLimit < baseline.heapLimit)
            || explicit && (launched.length !== 1 || launched[0].heapLimit !== baseline.heapLimit)) {
          throw new Error(`Launcher changed Node memory settings: ${JSON.stringify({ command, baseline, launched })}`);
        }
        if (!explicit && adaptive && baseline.heapLimit < 12 * 1024 ** 3
            && (launched.length !== 2 || !launched.some(row => row.heapLimit >= 16 * 1024 ** 3))) {
          throw new Error(`Launcher did not grow its default heap with available capacity: ${JSON.stringify({ command, launched })}`);
        }
      };
      for (const entry of modules) await check(process.execPath, [...scenario.flags, entry, '--help'], path.basename(entry) !== 'index.js');
      if (scenario.flags.length === 0) for (const entry of executables) await check(entry, ['--help'], true);
    }
    console.log('[cchistory] actual launchers preserve explicit heap settings and bound adaptive relaunch to one child');
  } finally {
    await rm(traceRoot, { recursive: true, force: true });
  }
}

async function assertShippedAgentSkill(cli, installedRoot) {
  const skillPath = path.join('skills', 'using-cchistory-lite', 'SKILL.md');
  const expected = await readFile(path.join(repoRoot, skillPath), 'utf8');
  const installed = await readFile(path.join(installedRoot, skillPath), 'utf8');
  const printed = (await execFile(cli, ['agent', 'skill'], { cwd: installedRoot })).stdout;
  if (installed !== expected || printed !== expected) {
    throw new Error('Installed agent skill differs from the repository skill or its CLI output.');
  }
  const inventory = JSON.parse((await execFile(cli, ['sources', '--json', '--source', 'codex',
    '--source-root', `codex=${path.join(repoRoot, 'mock_data', '.codex', 'sessions')}`], { cwd: installedRoot })).stdout);
  if (inventory.schema !== 'cchistory-lite-source-inventory/v1' || inventory.kind !== 'source_inventory'
      || inventory.sources.length !== 1 || inventory.sources[0].history_read !== false
      || inventory.sources[0].total_sessions !== null) throw new Error('Installed source discovery violated its metadata-only contract.');
  await readFile(path.join(installedRoot, 'schemas', 'cchistory-lite-source-inventory-v1.schema.json'), 'utf8');
}

async function assertAgentEvidence(cli, tempRoot) {
  const requestPath = path.join(tempRoot, 'agent-evidence-query.json');
  const fixtureRoot = path.join(repoRoot, 'mock_data', 'fixtures', 'agent-evidence');
  const run = async operations => {
    await writeFile(requestPath, JSON.stringify({ schema: 'cchistory-lite-query/v2', operations }));
    const output = await execFile(cli, ['query', '--request', requestPath, '--diagnostics', '--source', 'codex',
      '--source-root', `codex=${fixtureRoot}`, '--dir', '/fixture/agent-project', '--safe'], { cwd: tempRoot, maxBuffer: 1024 * 1024 });
    const result = JSON.parse(output.stdout);
    const events = output.stderr.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    if (!events.some(event => event.schema === 'cchistory-lite-diagnostic/v1' && event.kind === 'read_done')) {
      throw new Error('Installed diagnostic stream lost structured read completion.');
    }
    if (!events.some(event => event.kind === 'progress' && typeof event.stage_elapsed_ms === 'number'
      && event.stage_elapsed_ms >= 0 && typeof event.elapsed_ms === 'number')) {
      throw new Error('Installed diagnostic stream lost stage/attempt duration distinction.');
    }
    if (!result.read?.id || !result.read_status || result.projection_issues?.length || result.operations.some(op => op.status !== 'ok')) {
      throw new Error('Installed evidence query lost read identity, diagnostics or operation results.');
    }
    return result;
  };
  const first = await run([{ id: 'find', kind: 'search', query: 'checksum', content: 'conversation', limit: 5 },
    { id: 'read', kind: 'read', session_ref: 'sess:codex:evidence-parent', limit: 1, max_chars: 256 }]);
  const hit = first.operations[0].result.results[0];
  if (hit?.session_id !== 'sess:codex:evidence-parent' || hit.matched_session_id !== 'sess:codex:evidence-child' || hit.turn_id !== null) {
    throw new Error('Installed conversation search lost delegated evidence identity.');
  }
  const cursor = first.operations[1].result.next_cursor;
  if (!cursor) throw new Error('Installed evidence read did not offer continuation.');
  const second = await run([{ id: 'continue', kind: 'read', session_ref: 'sess:codex:evidence-parent', cursor, limit: 1, max_chars: 256 },
    { id: 'child', kind: 'read', session_ref: hit.matched_session_id, max_chars: 256 }]);
  if (!second.operations[0].result.messages.some(m => m.role === 'assistant' && m.text.includes('exponential backoff'))
    || !second.operations[1].result.messages.some(m => m.turn_id === null && m.text.includes('checksum'))) {
    throw new Error('Installed evidence continuation or child message read failed.');
  }
  const matches = await run([{ id: 'messages', kind: 'search', content: 'conversation', query: 'fixture', group_by: 'message', limit: 1 }]);
  const page = matches.operations[0].result;
  if (page.unit !== 'message' || page.total !== 4 || page.next_offset !== 1) throw new Error('Installed message search collapsed older evidence.');
  const hits = [...page.results];
  let offset = page.next_offset;
  while (offset !== null) {
    if (hits.length >= 4) throw new Error('Installed message continuation did not terminate.');
    const older = await run([{ id: 'older', kind: 'search', content: 'conversation', query: 'fixture', group_by: 'message', limit: 1, offset }]);
    hits.push(...older.operations[0].result.results);
    offset = older.operations[0].result.next_offset;
  }
  const oldHit = hits.find(hit => hit.matched_session_id === 'sess:codex:evidence-parent' && hit.role === 'user');
  if (new Set(hits.map(hit => hit.message_id)).size !== 4 || !oldHit?.turn_id) throw new Error('Installed message continuation lost identity.');
  const cited = await run([{ id: 'cite', kind: 'read', turn_ref: oldHit.turn_id }]);
  if (!cited.operations[0].result.messages.some(message => message.message_id === oldHit.message_id)) throw new Error('Installed older match could not be read by its citation.');
}

async function assertSelectiveLatest(cli, installedRoot, tempRoot) {
  const root = await mkdtemp(path.join(tempRoot, 'selective-fixture-'));
  for (const name of ['newest', 'tie-a', 'tie-b', 'oldest', 'empty']) {
    await copyFile(path.join(repoRoot, 'mock_data', 'fixtures', 'selective-latest', `${name}.jsonl`), path.join(root, `${name}.jsonl`));
  }
  const args = ['query', '--sql-file', path.join(installedRoot, 'docs', 'guide', 'queries', 'latest-sessions.sql'),
    '--params', '[2]', '--source', 'codex', '--source-root', `codex=${root}`, '--no-dir'];
  const selected = JSON.parse((await execFile(cli, args, { cwd: tempRoot })).stdout);
  const complete = JSON.parse((await execFile(cli, [...args, '--complete'], { cwd: tempRoot })).stdout);
  const result = selected.operations[0].result, reference = complete.operations[0].result;
  if (result.coverage.execution !== 'selective' || result.coverage.diagnostics !== 'observed'
    || result.total !== null || reference.total !== 4 || reference.coverage.execution !== 'complete'
    || JSON.stringify(result.rows) !== JSON.stringify(reference.rows) || selected.projection_issues.length) {
    throw new Error('Installed latest template selective/complete parity failed.');
  }
}

async function assertNoWorkspaceSpecs(root) {
  for (const packageJsonPath of await listPackageJsonFiles(root)) {
    const source = await readFile(packageJsonPath, 'utf8');
    if (source.includes('workspace:*')) {
      throw new Error(`Standalone artifact retained a workspace dependency: ${packageJsonPath}`);
    }
  }
}

async function listPackageJsonFiles(root) {
  const result = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) result.push(...await listPackageJsonFiles(target));
    else if (entry.name === 'package.json') result.push(target);
  }
  return result;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});

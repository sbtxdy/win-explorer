import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  TARGETS,
  syncDistToInstalledPlugin,
  validateDomIds,
  validateSharedExports,
  validateAppToolCalls,
  validateUiSourceCoverage,
  watchUi,
} from '../scripts/build-ui.mjs';
import { RUNTIME_ENTRIES, diffRuntimeSync } from '../scripts/check-sync.mjs';
import { activateStage, deployPlugin, smokeTestStagedServer } from '../scripts/deploy.mjs';
import {
  checkConfigAndRulesConsistency,
  checkMarkdownLinks,
  checkSkillsConsistency,
  checkZeroExternalDependencies,
  findDynamicImportSpecs,
  runDoctor,
} from '../scripts/doctor.mjs';
import { DEFAULT_TEST_TIMEOUT_MS, parseTestArgs } from '../scripts/run-tests.mjs';
import { PLUGIN_ROOT } from '../server/paths.mjs';
import { TOOLS } from '../server/tools/index.mjs';
import { useTempDir } from './helpers/fixtures.mjs';

test('doctor checkConfigAndRulesConsistency validates real repo and catches typos or missing model-visible tools', () => {
  const realRes = checkConfigAndRulesConsistency();
  assert.deepEqual(realRes.issues, []);
  assert.equal(realRes.toolCount, TOOLS.length);
  assert.equal(realRes.modelVisibleCount, 5);

  const typoRes = checkConfigAndRulesConsistency({
    rulesText: '使用 `show_files_inline`、`ask_card`、`show_card`、`open_explorer_browser`、`reveal_in_explorer` 以及错误名 `show_file_typo`。',
  });
  assert.ok(typoRes.issues.some((msg) => msg.includes('show_file_typo')));

  const missingDocRes = checkConfigAndRulesConsistency({
    rulesText: '只写了 `show_files_inline` 和 `ask_card`。',
  });
  assert.ok(missingDocRes.issues.some((msg) => msg.includes('open_explorer_browser')));
  assert.ok(missingDocRes.issues.some((msg) => msg.includes('reveal_in_explorer')));

  const badCfgRes = checkConfigAndRulesConsistency({
    mcpCfg: { mcpServers: { explorer: { tools: { ghost_tool: { eager: true } } } } },
  });
  assert.ok(badCfgRes.issues.some((msg) => msg.includes('ghost_tool')));
});

test('build-ui static contracts catch missing template DOM IDs and broken shared UI exports', () => {
  assert.throws(
    () =>
      validateDomIds(
        '<div id="existing"></div>',
        [{ relPath: 'ui/test.js', code: "const x = document.getElementById('typo-id');" }],
        'ui/test.html'
      ),
    /missing DOM id "#typo-id"/
  );

  assert.throws(
    () =>
      validateSharedExports(
        [{ relPath: 'ui/shared/rpc.js', code: 'function createBridge() {} window.WinExplorerRpc = { nested: { x: 1 }, createBridge };' }],
        [{ relPath: 'ui/page.js', code: 'const { missingFn } = window.WinExplorerRpc;' }],
        'ui/page.html'
      ),
    /WinExplorerRpc\.missingFn is not exported/
  );
  const shared = [{ relPath: 'shared.js', code: 'window.WinExplorerFoo = { nested: { x: 1 }, real() {} };' }];
  validateSharedExports(shared, [{ relPath: 'page.js', code: 'window.WinExplorerFoo.real();' }], 'page');
  assert.throws(() => validateSharedExports([
    ...shared, { relPath: 'shared2.js', code: 'function f() { window.WinExplorerFoo.missing(); }' }
  ], [], 'page'), /missing is not exported/);
  const caller = [{ relPath: 'page.js', code: "rpc.callServerTool(\n  'private_tool', {})" }];
  assert.throws(() => validateAppToolCalls(caller, []), /private_tool/);
  assert.throws(() => validateAppToolCalls(caller, [
    { name: 'private_tool', _meta: { ui: { visibility: ['model'] } } }
  ]), /unavailable/);
});

test('deployPlugin and diffRuntimeSync install runtime entries cleanly into isolated directory', async (t) => {
  const tmpDest = useTempDir(t, 'win-explorer-deploy-');
  fs.writeFileSync(path.join(tmpDest, 'plugin.json'), JSON.stringify({ name: 'win-explorer' }));
  fs.writeFileSync(path.join(tmpDest, 'obsolete-entry.js'), '// old plugin file');
  const before = diffRuntimeSync(PLUGIN_ROOT, path.join(tmpDest, 'not-installed'));
  assert.equal(before.installed, false);
  assert.equal(before.inSync, false);

  const installed = await deployPlugin({
    skipBuild: true,
    runTests: false,
    skipPs: process.env.WIN_EXPLORER_FAST === '1',
    destDirOverride: tmpDest,
  });
  assert.equal(installed.destDir, tmpDest);

  const after = diffRuntimeSync(PLUGIN_ROOT, tmpDest);
  assert.equal(after.installed, true);
  assert.equal(after.inSync, true);
  assert.equal(fs.existsSync(path.join(tmpDest, 'obsolete-entry.js')), false);

  // Mutate one installed file and verify drift detection catches it.
  fs.appendFileSync(path.join(tmpDest, 'README.md'), '\ndrift\n', 'utf8');
  const drifted = diffRuntimeSync(PLUGIN_ROOT, tmpDest);
  assert.equal(drifted.inSync, false);
  assert.ok(drifted.modified.includes('README.md'));

  // Junction / symlink destination must be flagged as non-synced instead of silently passing.
  const tmpLinkParent = useTempDir(t, 'win-explorer-junction-');
  const junctionPath = path.join(tmpLinkParent, 'linked-plugin');
  fs.symlinkSync(tmpDest, junctionPath, process.platform === 'win32' ? 'junction' : 'dir');
  const linkedReport = diffRuntimeSync(PLUGIN_ROOT, junctionPath);
  assert.equal(linkedReport.installed, true);
  assert.equal(linkedReport.isSymlink, true);
  assert.equal(linkedReport.inSync, false);

  // P1-5: runDoctor reports symlink/junction explicitly instead of misleading "M=0, +=0, -=0" drift.
  let doctorOut = '';
  const origStdoutWrite = process.stdout.write;
  const origStderrWrite = process.stderr.write;
  process.stdout.write = (chunk) => {
    doctorOut += String(chunk);
    return true;
  };
  process.stderr.write = () => true;
  let docRes;
  try {
    docRes = runDoctor({ strict: true, skipPs: true, destDirOverride: junctionPath });
  } finally {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
  }
  assert.equal(docRes.ok, false);
  assert.match(doctorOut, /symlink\/junction/i);
  assert.equal(doctorOut.includes('M=0, +=0, -=0'), false);
});

test('doctor rejects an eager app-only tool and invalid or union-only nested schemas', () => {
  const tool = {
    name: 'internal', _meta: { ui: { visibility: ['app'] } },
    inputSchema: {
      type: 'object',
      properties: {
        rows: { type: 'array' },
        arrayType: { type: ['string', 'null'] },
        unionItems: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'object', properties: { a: { type: 'string' } } }] } },
        unionField: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      },
    },
  };
  const { issues } = checkConfigAndRulesConsistency({
    tools: [tool],
    rulesText: '不要引用 app-only 工具 `internal_app_tool`',
    mcpCfg: { mcpServers: { explorer: { tools: { internal: { eager: true } } } } },
  });
  assert.ok(issues.some((line) => line.includes('model-visible')));
  assert.ok(issues.some((line) => line.includes('rows') && line.includes('items')));
  assert.ok(issues.some((line) => line.includes('arrayType') && line.includes('missing concrete type')));
  assert.ok(issues.some((line) => line.includes('unionItems.items.anyOf')));
  assert.ok(issues.some((line) => line.includes('unionField.anyOf')));

  const appOnlyMention = checkConfigAndRulesConsistency({
    rulesText: '使用 `show_files_inline`、`ask_card`、`open_explorer_browser`、`reveal_in_explorer` 与 `trash_entries`。',
  });
  assert.ok(appOnlyMention.issues.some((line) => line.includes('trash_entries')));
});

test('failed installation switch restores the complete previous directory', async (t) => {
  const parent = useTempDir(t, 'win-explorer-rollback-');
  const dest = path.join(parent, 'plugin');
  fs.mkdirSync(dest);
  fs.writeFileSync(path.join(dest, 'plugin.json'), JSON.stringify({ name: 'win-explorer' }));
  fs.writeFileSync(path.join(dest, 'original.txt'), 'intact');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(from) === 'new' && to === dest) throw new Error('simulated sharing violation');
    return rename(from, to);
  });
  await assert.rejects(deployPlugin({ destDirOverride: dest, skipBuild: true, skipPs: true }), /sharing violation/);
  assert.deepEqual(fs.readdirSync(dest).sort(), ['original.txt', 'plugin.json']);
  assert.equal(fs.readFileSync(path.join(dest, 'original.txt'), 'utf8'), 'intact');
  assert.deepEqual(fs.readdirSync(parent), ['plugin']);
});

test('deployment handles a locked installation root and rolls back a locked child', async (t) => {
  const parent = useTempDir(t, 'win-explorer-locked-');
  const dest = path.join(parent, 'plugin');
  fs.mkdirSync(dest);
  fs.mkdirSync(path.join(dest, 'server'));
  fs.writeFileSync(path.join(dest, 'server', 'index.mjs'), 'original server');
  fs.writeFileSync(path.join(dest, 'plugin.json'), '{"name":"win-explorer","version":"old"}');
  fs.writeFileSync(path.join(dest, 'legacy.js'), 'old');
  const rename = fs.renameSync;
  let lockChild = true;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === dest || from === path.join(dest, 'server') || (lockChild && from === path.join(dest, 'server', 'index.mjs'))) {
      throw Object.assign(new Error('simulated sharing violation'), { code: 'EBUSY' });
    }
    return rename(from, to);
  });
  const install = () => deployPlugin({ destDirOverride: dest, skipBuild: true, skipPs: true });
  await assert.rejects(install(), /sharing violation/);
  assert.deepEqual(fs.readdirSync(dest).sort(), ['legacy.js', 'plugin.json', 'server']);
  assert.equal(fs.readFileSync(path.join(dest, 'server', 'index.mjs'), 'utf8'), 'original server');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dest, 'plugin.json'))).version, 'old');
  lockChild = false;
  await install();
  assert.equal(diffRuntimeSync(PLUGIN_ROOT, dest).inSync, true);
  assert.equal(fs.existsSync(path.join(dest, 'legacy.js')), false);
});

test('doctor checkZeroExternalDependencies passes real repo and rejects external packages or imports', (t) => {
  const realRes = checkZeroExternalDependencies();
  assert.deepEqual(realRes.issues, []);
  assert.ok(realRes.scannedFiles >= 25);

  const tmpRoot = useTempDir(t, 'win-explorer-deps-');
  fs.mkdirSync(path.join(tmpRoot, 'server'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpRoot, 'package.json'),
    JSON.stringify({
      name: 'fixture',
      dependencies: { lodash: '^4.0.0' },
      devDependencies: { eslint: '^9.0.0' },
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(tmpRoot, 'server', 'ok.mjs'),
    "import fs from 'node:fs';\nimport './other.mjs';\n",
    'utf8'
  );
  fs.writeFileSync(
    path.join(tmpRoot, 'server', 'bad.mjs'),
    "import x from 'lodash';\n// import y from 'ignored-pkg';\nconst c = await import('chalk');\n",
    'utf8'
  );

  const badRes = checkZeroExternalDependencies({ rootDir: tmpRoot });
  assert.equal(badRes.scannedFiles, 2);
  assert.ok(badRes.issues.some((msg) => msg.includes('dependencies') && msg.includes('lodash')));
  assert.ok(badRes.issues.some((msg) => msg.includes('devDependencies') && msg.includes('eslint')));
  assert.ok(badRes.issues.some((msg) => msg.includes('server/bad.mjs') && msg.includes('lodash')));
  assert.ok(badRes.issues.some((msg) => msg.includes('server/bad.mjs') && msg.includes('chalk')));
  assert.equal(
    badRes.issues.some((msg) => msg.includes('node:fs') || msg.includes('./other.mjs') || msg.includes('ignored-pkg')),
    false
  );

  fs.mkdirSync(path.join(tmpRoot, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'ui', 'inline'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpRoot, 'tests', 'bad.test.mjs'),
    "import { expect } from 'vitest';\nconst fake = \"await import('not-real')\";\n",
    'utf8'
  );
  fs.writeFileSync(
    path.join(tmpRoot, 'ui', 'inline', 'template.html'),
    '<script src="https://cdn.example.com/polyfill.js"></script>\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(tmpRoot, 'ui', 'inline', 'inline.css'),
    '@import url("https://cdn.example.com/reset.css");\n',
    'utf8'
  );
  const fullBad = checkZeroExternalDependencies({ rootDir: tmpRoot });
  assert.ok(fullBad.issues.some((msg) => msg.includes('tests/bad.test.mjs') && msg.includes('vitest')));
  assert.equal(fullBad.issues.some((msg) => msg.includes('not-real')), false);
  assert.ok(fullBad.issues.some((msg) => msg.includes('ui/inline/template.html') && msg.includes('polyfill.js')));
  assert.ok(fullBad.issues.some((msg) => msg.includes('ui/inline/inline.css') && msg.includes('reset.css')));
});

test('validateUiSourceCoverage, rules lazy-tool signatures, and checkMarkdownLinks pass real repo and catch drift', (t) => {
  validateUiSourceCoverage();
  const realLinks = checkMarkdownLinks();
  assert.deepEqual(realLinks.issues, []);
  assert.equal(realLinks.scannedFiles, 5);

  const realSkills = checkSkillsConsistency();
  assert.deepEqual(realSkills.issues, []);
  assert.equal(realSkills.scannedFiles, 2);

  const tmpRoot = useTempDir(t, 'win-explorer-guards-');
  fs.mkdirSync(path.join(tmpRoot, 'ui', 'shared'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'ui', 'shared', 'orphan.js'), 'function unused() {}\n', 'utf8');
  assert.throws(
    () => validateUiSourceCoverage(tmpRoot, []),
    /Unreferenced UI source file[\s\S]*ui\/shared\/orphan\.js/
  );

  const driftRes = checkConfigAndRulesConsistency({
    rulesText: [
      '使用 `show_files_inline`、`ask_card`。',
      '- `open_explorer_browser`: `{ path: string, mode?: "directory"|"bogus", ghost?: boolean }`',
      '- `reveal_in_explorer`: `{ path?: string }`',
    ].join('\n'),
  });
  assert.ok(driftRes.issues.some((msg) => msg.includes('open_explorer_browser.path') && msg.includes('optional')));
  assert.ok(driftRes.issues.some((msg) => msg.includes('open_explorer_browser.mode') && msg.includes('enum')));
  assert.ok(driftRes.issues.some((msg) => msg.includes('unknown parameter "ghost"')));
  assert.ok(driftRes.issues.some((msg) => msg.includes('reveal_in_explorer.path') && msg.includes('required')));

  fs.writeFileSync(
    path.join(tmpRoot, 'README.md'),
    '# 标题\n\n[ok](#标题) [bad-anchor](#不存在) [bad-file](./missing.md)\n<img src="./missing.png" />\n',
    'utf8'
  );
  fs.mkdirSync(path.join(tmpRoot, 'skills', 'demo'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpRoot, 'skills', 'demo', 'SKILL.md'),
    '---\nname: wrong-name\ndescription: Demo skill\n---\n\nSee [broken](./nope.md) and call `trash_entries` or `ghost_tool` or ToolName: "list_directory".\n',
    'utf8'
  );
  const badLinks = checkMarkdownLinks({ rootDir: tmpRoot });
  assert.ok(badLinks.issues.some((msg) => msg.includes('#不存在')));
  assert.ok(badLinks.issues.some((msg) => msg.includes('./missing.md')));
  assert.ok(badLinks.issues.some((msg) => msg.includes('./missing.png')));
  assert.ok(badLinks.issues.some((msg) => msg.includes('skills/demo/SKILL.md') && msg.includes('./nope.md')));
  assert.equal(badLinks.issues.some((msg) => msg.includes('#标题')), false);

  const badSkills = checkSkillsConsistency({ rootDir: tmpRoot });
  assert.equal(badSkills.scannedFiles, 1);
  assert.ok(badSkills.issues.some((msg) => msg.includes('wrong-name') && msg.includes('demo')));
  assert.ok(badSkills.issues.some((msg) => msg.includes('trash_entries') && msg.includes('app-only')));
  assert.ok(badSkills.issues.some((msg) => msg.includes('ghost_tool') && msg.includes('unknown')));
  assert.ok(badSkills.issues.some((msg) => msg.includes('list_directory') && msg.includes('app-only')));
});

test('activateStage preserves NTFS case-only renames in locked dirs and diffRuntimeSync reports case drift as modified instead of missing+extra', (t) => {
  const root = useTempDir(t, 'win-explorer-ntfs-case-');
  const target = path.join(root, 'target');
  const stage = path.join(root, 'stage');
  const previous = path.join(root, 'previous');
  fs.mkdirSync(target);
  fs.mkdirSync(stage);
  fs.writeFileSync(path.join(target, 'Foo.mjs'), 'old-content', 'utf8');
  fs.writeFileSync(path.join(target, 'plugin.json'), '{"name":"win-explorer","version":"1"}', 'utf8');
  fs.writeFileSync(path.join(stage, 'foo.mjs'), 'new-content', 'utf8');
  fs.writeFileSync(path.join(stage, 'plugin.json'), '{"name":"win-explorer","version":"2"}', 'utf8');

  const move = (from, to) => {
    if (from === target) {
      throw Object.assign(new Error('locked target root'), { code: 'EBUSY' });
    }
    fs.renameSync(from, to);
  };
  activateStage(target, stage, previous, fs.lstatSync(target), move);

  const entriesAfter = fs.readdirSync(target);
  assert.ok(entriesAfter.includes('foo.mjs'), `expected exact lowercase foo.mjs, got ${entriesAfter.join(', ')}`);
  assert.equal(fs.readFileSync(path.join(target, 'foo.mjs'), 'utf8'), 'new-content');
  assert.equal(fs.readFileSync(path.join(previous, 'Foo.mjs'), 'utf8'), 'old-content');

  // diffRuntimeSync must not misreport case-only drift as missing + extra.
  const srcRoot = path.join(root, 'src');
  const dstRoot = path.join(root, 'dst');
  fs.mkdirSync(path.join(srcRoot, 'server'), { recursive: true });
  fs.mkdirSync(path.join(dstRoot, 'server'), { recursive: true });
  fs.writeFileSync(path.join(srcRoot, 'plugin.json'), '{"name":"win-explorer"}', 'utf8');
  fs.writeFileSync(path.join(dstRoot, 'plugin.json'), '{"name":"win-explorer"}', 'utf8');
  fs.writeFileSync(path.join(srcRoot, 'README.md'), 'same-doc', 'utf8');
  fs.writeFileSync(path.join(dstRoot, 'readme.md'), 'same-doc', 'utf8');
  fs.writeFileSync(path.join(srcRoot, 'server', 'index.mjs'), 'same-srv', 'utf8');
  fs.writeFileSync(path.join(dstRoot, 'server', 'Index.mjs'), 'same-srv', 'utf8');

  const report = diffRuntimeSync(srcRoot, dstRoot);
  assert.equal(report.inSync, false);
  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.extra, []);
  assert.deepEqual(report.modified.sort(), ['README.md', 'server/index.mjs']);
});

test('deploy transaction lock self-heals committed and dead-staging remnants, blocks live/activating locks, and retries transient EBUSY', async (t) => {
  const parent = useTempDir(t, 'win-explorer-lockheal-');
  const dest = path.join(parent, 'plugin');
  const txDir = path.join(parent, '.plugin.deploy');
  const lockFile = path.join(txDir, '.lock.json');

  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  assert.ok(Number.isInteger(deadPid) && deadPid > 0);

  // 1) Live staging lock must block deployment and preserve transaction dir.
  fs.mkdirSync(txDir, { recursive: true });
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), phase: 'staging' }), 'utf8');
  await assert.rejects(
    deployPlugin({ destDirOverride: dest, skipBuild: true, skipPs: true, skipSmoke: true }),
    /Deployment in progress or interrupted/
  );
  assert.equal(fs.existsSync(txDir), true);

  // 2) Activating lock (even with dead PID) must block deployment to protect recovery files.
  fs.writeFileSync(lockFile, JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString(), phase: 'activating' }), 'utf8');
  await assert.rejects(
    deployPlugin({ destDirOverride: dest, skipBuild: true, skipPs: true, skipSmoke: true }),
    /Deployment in progress or interrupted/
  );
  assert.equal(fs.existsSync(txDir), true);

  // 3) Committed lock auto-cleans and deploys cleanly.
  fs.writeFileSync(lockFile, JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString(), phase: 'committed' }), 'utf8');
  await deployPlugin({ destDirOverride: dest, skipBuild: true, skipPs: true, skipSmoke: true });
  assert.equal(fs.existsSync(txDir), false);
  assert.equal(diffRuntimeSync(PLUGIN_ROOT, dest).inSync, true);

  // 4) Dead staging lock auto-cleans AND transient EBUSY on rename retries and succeeds.
  fs.mkdirSync(txDir, { recursive: true });
  fs.writeFileSync(lockFile, JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString(), phase: 'staging' }), 'utf8');
  const origRename = fs.renameSync;
  let transientCount = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === dest && transientCount < 2) {
      transientCount += 1;
      throw Object.assign(new Error('transient defender lock'), { code: 'EBUSY' });
    }
    return origRename(from, to);
  });
  await deployPlugin({ destDirOverride: dest, skipBuild: true, skipPs: true, skipSmoke: true });
  assert.equal(transientCount, 2);
  assert.equal(fs.existsSync(txDir), false);
  assert.equal(diffRuntimeSync(PLUGIN_ROOT, dest).inSync, true);
});

test('smokeTestStagedServer verifies real staged MCP startup and catches missing modules or timeouts', (t) => {
  const realSmoke = smokeTestStagedServer(PLUGIN_ROOT);
  assert.equal(realSmoke.serverInfo.name, 'win-explorer');
  assert.ok(realSmoke.toolCount > 0);
  assert.equal(realSmoke.resourceCount, 4);

  const tmpRoot = useTempDir(t, 'win-explorer-smoke-fail-');
  const missingDepStage = path.join(tmpRoot, 'missing-dep');
  fs.mkdirSync(path.join(missingDepStage, 'server'), { recursive: true });
  fs.copyFileSync(path.join(PLUGIN_ROOT, 'server', 'index.mjs'), path.join(missingDepStage, 'server', 'index.mjs'));
  assert.throws(
    () => smokeTestStagedServer(missingDepStage, { timeoutMs: 2500 }),
    /exited with code/
  );

  const hangStage = path.join(tmpRoot, 'hang');
  fs.mkdirSync(path.join(hangStage, 'server'), { recursive: true });
  fs.writeFileSync(path.join(hangStage, 'server', 'index.mjs'), 'setTimeout(() => {}, 10000);\n', 'utf8');
  assert.throws(
    () => smokeTestStagedServer(hangStage, { timeoutMs: 300 }),
    /timed out/
  );
});

test('syncDistToInstalledPlugin atomically copies dist/*.html and rejects unsafe destinations', (t) => {
  const root = useTempDir(t, 'win-explorer-syncdist-');
  const fakeRepo = path.join(root, 'repo');
  const installed = path.join(root, 'installed');
  fs.mkdirSync(path.join(fakeRepo, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(fakeRepo, 'plugin.json'), JSON.stringify({ name: 'win-explorer', version: '4.0.0' }), 'utf8');
  fs.writeFileSync(path.join(fakeRepo, 'dist', 'inline.html'), '<html>inline-v2</html>\n', 'utf8');
  fs.writeFileSync(path.join(fakeRepo, 'dist', 'app.html'), '<html>app-v2</html>\n', 'utf8');
  fs.writeFileSync(path.join(fakeRepo, 'dist', 'question.html'), '<html>question-v2</html>\n', 'utf8');
  fs.writeFileSync(path.join(fakeRepo, 'dist', 'card.html'), '<html>card-v2</html>\n', 'utf8');

  // Missing destination dir is rejected.
  assert.throws(
    () => syncDistToInstalledPlugin({ rootDir: fakeRepo, destDirOverride: installed }),
    /does not exist[\s\S]*npm run deploy/i
  );

  // Valid installed plugin dir without dist/ yet: creates dist/, copies HTMLs, leaves server/ untouched.
  fs.mkdirSync(path.join(installed, 'server'), { recursive: true });
  fs.writeFileSync(path.join(installed, 'plugin.json'), JSON.stringify({ name: 'win-explorer', version: '4.0.0' }), 'utf8');
  fs.writeFileSync(path.join(installed, 'server', 'index.mjs'), '// untouched server\n', 'utf8');

  const synced = syncDistToInstalledPlugin({ rootDir: fakeRepo, destDirOverride: installed });
  assert.equal(synced.destDir, installed);
  assert.deepEqual(
    synced.files,
    TARGETS.map((target) => target.outPath)
  );
  assert.equal(fs.readFileSync(path.join(installed, 'dist', 'inline.html'), 'utf8'), '<html>inline-v2</html>\n');
  assert.equal(fs.readFileSync(path.join(installed, 'dist', 'app.html'), 'utf8'), '<html>app-v2</html>\n');
  assert.equal(fs.readFileSync(path.join(installed, 'dist', 'question.html'), 'utf8'), '<html>question-v2</html>\n');
  assert.equal(fs.readFileSync(path.join(installed, 'dist', 'card.html'), 'utf8'), '<html>card-v2</html>\n');
  assert.equal(fs.readFileSync(path.join(installed, 'server', 'index.mjs'), 'utf8'), '// untouched server\n');

  // Symlink / junction destination must be rejected.
  const linkPath = path.join(root, 'linked-installed');
  fs.symlinkSync(installed, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(
    () => syncDistToInstalledPlugin({ rootDir: fakeRepo, destDirOverride: linkPath }),
    /symlink\/junction/i
  );

  // Non-matching plugin.json name must be rejected.
  const wrongPlugin = path.join(root, 'other-plugin');
  fs.mkdirSync(wrongPlugin, { recursive: true });
  fs.writeFileSync(path.join(wrongPlugin, 'plugin.json'), JSON.stringify({ name: 'other-plugin', version: '1.0.0' }), 'utf8');
  assert.throws(
    () => syncDistToInstalledPlugin({ rootDir: fakeRepo, destDirOverride: wrongPlugin }),
    /name mismatch/i
  );

  // Missing plugin.json must be rejected.
  const emptyDir = path.join(root, 'empty-dir');
  fs.mkdirSync(emptyDir, { recursive: true });
  assert.throws(
    () => syncDistToInstalledPlugin({ rootDir: fakeRepo, destDirOverride: emptyDir }),
    /missing plugin\.json/i
  );

  // CLI rejects --check combined with --watch.
  const cliRes = spawnSync(process.execPath, ['scripts/build-ui.mjs', '--check', '--watch'], {
    cwd: PLUGIN_ROOT,
    encoding: 'utf8',
  });
  assert.notEqual(cliRes.status, 0);
  assert.match(cliRes.stderr, /--check cannot be combined with --watch/);
});

test('watchUi performs initial build, debounces edits, catches errors, and closes cleanly', async (t) => {
  const root = useTempDir(t, 'win-explorer-watchui-');
  const workspace = path.join(root, 'workspace');
  const installed = path.join(root, 'installed');
  fs.mkdirSync(path.join(workspace, 'ui', 'shared'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'ui', 'mini'), { recursive: true });
  fs.mkdirSync(installed, { recursive: true });

  fs.writeFileSync(path.join(workspace, 'plugin.json'), JSON.stringify({ name: 'mini-explorer', version: '1.2.3' }), 'utf8');
  fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ name: 'mini-explorer', version: '1.2.3' }), 'utf8');
  fs.writeFileSync(path.join(installed, 'plugin.json'), JSON.stringify({ name: 'mini-explorer', version: '1.2.3' }), 'utf8');

  const templatePath = path.join(workspace, 'ui', 'mini', 'template.html');
  fs.writeFileSync(
    templatePath,
    '<!DOCTYPE html><html><head><style>/*__SHARED_CSS__*//*__PAGE_CSS__*/</style></head><body><div id="root">v1 __APP_VERSION__</div><script>/*__SHARED_JS__*/\n/*__PAGE_JS__*/</script></body></html>\n',
    'utf8'
  );
  fs.writeFileSync(path.join(workspace, 'ui', 'shared', 'theme.css'), 'body { color: black; }\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'ui', 'mini', 'mini.css'), '#root { margin: 0; }\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'ui', 'shared', 'shared.js'), 'window.WinExplorerMini = { ping() { return 1; } };\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'ui', 'mini', 'page.js'), 'const el = document.getElementById("root"); void el;\n', 'utf8');

  const miniTargets = [
    {
      name: 'mini',
      outPath: 'dist/mini.html',
      template: 'ui/mini/template.html',
      sharedCss: ['ui/shared/theme.css'],
      pageCss: 'ui/mini/mini.css',
      sharedScripts: ['ui/shared/shared.js'],
      pageScripts: ['ui/mini/page.js'],
    },
  ];

  const builds = [];
  const errors = [];
  let waitBuildResolve = null;
  let waitErrorResolve = null;

  const handle = watchUi({
    rootDir: workspace,
    minify: true,
    syncDist: true,
    destDirOverride: installed,
    debounceMs: 40,
    targets: miniTargets,
    onBuild: (info) => {
      builds.push(info);
      if (waitBuildResolve) {
        const resolve = waitBuildResolve;
        waitBuildResolve = null;
        resolve(info);
      }
    },
    onError: (err, meta) => {
      errors.push({ err, meta });
      if (waitErrorResolve) {
        const resolve = waitErrorResolve;
        waitErrorResolve = null;
        resolve({ err, meta });
      }
    },
  });
  t.after(() => handle.close());

  assert.equal(builds.length, 1);
  assert.equal(builds[0].reason, 'initial');
  assert.equal(builds[0].synced?.destDir, installed);
  assert.match(fs.readFileSync(path.join(installed, 'dist', 'mini.html'), 'utf8'), /v1 1\.2\.3/);

  // Trigger a rebuild by editing template.html.
  const nextBuild = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for watchUi rebuild')), 3000);
    waitBuildResolve = (info) => {
      clearTimeout(timer);
      resolve(info);
    };
  });
  fs.writeFileSync(
    templatePath,
    '<!DOCTYPE html><html><head><style>/*__SHARED_CSS__*//*__PAGE_CSS__*/</style></head><body><div id="root">v2 __APP_VERSION__</div><script>/*__SHARED_JS__*/\n/*__PAGE_JS__*/</script></body></html>\n',
    'utf8'
  );
  await nextBuild;
  assert.equal(builds.length, 2);
  assert.match(fs.readFileSync(path.join(installed, 'dist', 'mini.html'), 'utf8'), /v2 1\.2\.3/);

  // Trigger a build error (missing DOM id) and verify watcher catches it without crashing.
  const nextError = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for watchUi error callback')), 3000);
    waitErrorResolve = (info) => {
      clearTimeout(timer);
      resolve(info);
    };
  });
  fs.writeFileSync(
    templatePath,
    '<!DOCTYPE html><html><head><style>/*__SHARED_CSS__*//*__PAGE_CSS__*/</style></head><body><div id="renamed">v3 __APP_VERSION__</div><script>/*__SHARED_JS__*/\n/*__PAGE_JS__*/</script></body></html>\n',
    'utf8'
  );
  const errEvent = await nextError;
  assert.match(errEvent.err.message, /missing DOM id "#root"/);
  assert.equal(errors.length, 1);

  // Closing twice is safe and leaves zero active handles.
  handle.close();
  handle.close();
});

test('deployPlugin with uiOnly fast-syncs dist/*.html without touching server files and rejects uninstalled dir', async (t) => {
  const root = useTempDir(t, 'win-explorer-deploy-ui-');
  const missingDest = path.join(root, 'not-installed-yet');

  await assert.rejects(
    deployPlugin({ uiOnly: true, skipBuild: true, destDirOverride: missingDest }),
    /does not exist[\s\S]*npm run deploy/i
  );

  const installedDest = path.join(root, 'installed-plugin');
  fs.mkdirSync(path.join(installedDest, 'server'), { recursive: true });
  fs.writeFileSync(path.join(installedDest, 'plugin.json'), JSON.stringify({ name: 'win-explorer', version: '4.0.0' }), 'utf8');
  fs.writeFileSync(path.join(installedDest, 'server', 'custom-marker.mjs'), 'export const kept = true;\n', 'utf8');

  const res = await deployPlugin({
    uiOnly: true,
    skipBuild: true,
    destDirOverride: installedDest,
  });

  assert.equal(res.uiOnly, true);
  assert.equal(res.pluginName, 'win-explorer');
  assert.equal(res.destDir, installedDest);
  assert.deepEqual(
    res.files,
    TARGETS.map((target) => target.outPath)
  );
  assert.equal(
    fs.readFileSync(path.join(installedDest, 'server', 'custom-marker.mjs'), 'utf8'),
    'export const kept = true;\n'
  );
  for (const target of TARGETS) {
    assert.equal(
      fs.readFileSync(path.join(installedDest, target.outPath), 'utf8'),
      fs.readFileSync(path.join(PLUGIN_ROOT, target.outPath), 'utf8')
    );
  }
});

test('parseTestArgs parses --fast, --skip-build, --grep, --timeout, and positional filters', () => {
  assert.deepEqual(parseTestArgs([]), {
    fast: false,
    skipBuild: false,
    grep: null,
    timeoutMs: DEFAULT_TEST_TIMEOUT_MS,
    filters: [],
  });

  assert.deepEqual(parseTestArgs(['--fast', 'ui-question', '--grep', 'draft', '--timeout', '30000']), {
    fast: true,
    skipBuild: false,
    grep: 'draft',
    timeoutMs: 30000,
    filters: ['ui-question'],
  });

  assert.deepEqual(parseTestArgs(['--skip-build', '--grep=bar baz', '--timeout=45000', 'scripts', 'git']), {
    fast: false,
    skipBuild: true,
    grep: 'bar baz',
    timeoutMs: 45000,
    filters: ['scripts', 'git'],
  });

  assert.deepEqual(parseTestArgs(['--fast', '--', 'paths', '--not-a-flag']), {
    fast: true,
    skipBuild: false,
    grep: null,
    timeoutMs: DEFAULT_TEST_TIMEOUT_MS,
    filters: ['paths', '--not-a-flag'],
  });

  assert.throws(() => parseTestArgs(['--grep']), /--grep requires/);
  assert.throws(() => parseTestArgs(['--grep=']), /--grep requires/);
  assert.throws(() => parseTestArgs(['--timeout', '0']), /positive integer/);
  assert.throws(() => parseTestArgs(['--timeout=-5']), /positive integer/);
  assert.throws(() => parseTestArgs(['--timeout=abc']), /positive integer/);
  assert.throws(() => parseTestArgs(['--unknown-flag']), /Unknown option/);
});

test('plugin skills are included in RUNTIME_ENTRIES, have valid frontmatter/encoding, and are tracked by diffRuntimeSync', (t) => {
  assert.ok(RUNTIME_ENTRIES.includes('skills'), 'RUNTIME_ENTRIES must include skills');

  const expectedSkills = [
    { name: 'changes', relPath: 'skills/changes/SKILL.md' },
    { name: 'explore', relPath: 'skills/explore/SKILL.md' },
  ];

  const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
  for (const { name, relPath } of expectedSkills) {
    const absPath = path.join(PLUGIN_ROOT, ...relPath.split('/'));
    assert.equal(fs.existsSync(absPath), true, `${relPath} must exist`);

    const rawBytes = fs.readFileSync(absPath);
    assert.equal(
      rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf,
      false,
      `${relPath} must not have a UTF-8 BOM`
    );
    assert.equal(rawBytes.includes(0x0d), false, `${relPath} must use LF line endings`);

    const text = utf8Decoder.decode(rawBytes);
    const fmMatch = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
    assert.ok(fmMatch, `${relPath} must start with valid YAML frontmatter`);

    const frontmatter = {};
    for (const line of fmMatch[1].split('\n')) {
      if (!line.trim()) continue;
      const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.+)$/);
      assert.ok(kv, `${relPath} frontmatter line must be key: value (got: ${line})`);
      frontmatter[kv[1]] = kv[2].trim();
    }
    assert.equal(frontmatter.name, name, `${relPath} frontmatter name must match directory name`);
    assert.ok(
      typeof frontmatter.description === 'string' && frontmatter.description.length >= 20,
      `${relPath} must provide a non-empty description`
    );
    assert.ok(fmMatch[2].trim().length > 0, `${relPath} must include non-empty markdown instructions`);
  }

  // Verify diffRuntimeSync tracks missing, modified, and extra files inside skills/.
  const root = useTempDir(t, 'win-explorer-skills-sync-');
  const srcRoot = path.join(root, 'src');
  const dstRoot = path.join(root, 'dst');
  fs.mkdirSync(path.join(srcRoot, 'skills', 'changes'), { recursive: true });
  fs.mkdirSync(path.join(srcRoot, 'skills', 'explore'), { recursive: true });
  fs.mkdirSync(dstRoot, { recursive: true });
  fs.writeFileSync(path.join(srcRoot, 'plugin.json'), '{"name":"win-explorer"}\n', 'utf8');
  fs.writeFileSync(path.join(dstRoot, 'plugin.json'), '{"name":"win-explorer"}\n', 'utf8');
  for (const { relPath } of expectedSkills) {
    fs.copyFileSync(path.join(PLUGIN_ROOT, ...relPath.split('/')), path.join(srcRoot, ...relPath.split('/')));
  }

  const missingReport = diffRuntimeSync(srcRoot, dstRoot);
  assert.equal(missingReport.inSync, false);
  assert.deepEqual(
    missingReport.missing.sort(),
    ['skills/changes/SKILL.md', 'skills/explore/SKILL.md']
  );

  fs.cpSync(path.join(srcRoot, 'skills'), path.join(dstRoot, 'skills'), { recursive: true });
  const syncedReport = diffRuntimeSync(srcRoot, dstRoot);
  assert.equal(syncedReport.inSync, true);

  fs.appendFileSync(path.join(dstRoot, 'skills', 'changes', 'SKILL.md'), '\ndrift\n', 'utf8');
  const modifiedReport = diffRuntimeSync(srcRoot, dstRoot);
  assert.equal(modifiedReport.inSync, false);
  assert.deepEqual(modifiedReport.modified, ['skills/changes/SKILL.md']);

  fs.mkdirSync(path.join(dstRoot, 'skills', 'stale'), { recursive: true });
  fs.writeFileSync(path.join(dstRoot, 'skills', 'stale', 'SKILL.md'), '---\nname: stale\ndescription: extra\n---\n', 'utf8');
  const extraReport = diffRuntimeSync(srcRoot, dstRoot);
  assert.equal(extraReport.inSync, false);
  assert.ok(extraReport.extra.includes('skills/stale/SKILL.md'));
});

test('doctor findDynamicImportSpecs tracks regex quotes, division, and nested template interpolations accurately including real repo scripts', (t) => {
  // 1) Quotes inside regex literals and char classes must never desynchronize scanning.
  const regexCases = [
    "#!/usr/bin/env -S node",
    "const r1 = /'/g;",
    'const r2 = /"/g;',
    "const r3 = /`/g;",
    "const r4 = /['\"`]/g;",
    "const r5 = /[/'\"]/g;",
    "const r6 = /\\/'/g;",
    "const r7 = /import\\('fake-in-regex'\\)/g;",
    "const a = 10 / 2; const s = 'a / b';",
    "const propDiv = obj.return / 2; const s2 = \"x / y\";",
    "const objDiv = { valueOf: () => 2 } / 2; const s3 = 'z / w';",
    "for await (const x of /'/g.exec(s) || []) { await import('after-for-await'); }",
    "class C extends /'/.constructor {} await import('after-extends');",
    "if (a > 0) /'/g.test(s); await import('after-if-regex');",
    "const withAttrs = await import(/* note */ 'with-attrs' /* end */, { with: { type: 'json' } });",
    "const tplSpec = await import(`static-tpl-spec`);",
    "const dynTpl = await import(`./dir/${a}`);",
    "obj.import('prop-ignored');",
    "obj?.require('opt-ignored');",
    "const ignoredStr = \"import('in-str')\";",
    "// require('in-line-comment')",
    "/* import('in-block-comment') */",
    "const r = require('after-all-regexes');",
  ].join('\n');
  assert.deepEqual(findDynamicImportSpecs(regexCases), [
    'after-for-await',
    'after-extends',
    'after-if-regex',
    'with-attrs',
    'static-tpl-spec',
    'after-all-regexes',
  ]);

  // 2) Nested template interpolations (including braces, strings, comments, regexes inside ${...}).
  const tplCases = [
    "const plain = `import('fake-in-tpl') \\${await import('escaped-tpl')}`;",
    "const interp = `head ${await import('in-tpl')} tail`;",
    "const nested = `outer ${`inner ${require('nested-tpl')}`}`;",
    "const withObj = `${{ a: 1, b: await import('obj-in-tpl') }}`;",
    "const withHardTokens = `${x.replace(/'/g, '\"')} ${'}'} ${/* } */ await import('after-hard-tpl')}`;",
    "const tail = await import('after-all-tpls');",
  ].join('\n');
  assert.deepEqual(findDynamicImportSpecs(tplCases), [
    'in-tpl',
    'nested-tpl',
    'obj-in-tpl',
    'after-hard-tpl',
    'after-all-tpls',
  ]);

  // 3) Real scripts/build-ui.mjs (previously blinded by regex quotes) and all real JS/MJS repo sources must never desync.
  const buildUiSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'scripts', 'build-ui.mjs'), 'utf8');
  assert.deepEqual(findDynamicImportSpecs(buildUiSrc), []);
  assert.deepEqual(
    findDynamicImportSpecs(`${buildUiSrc}\nawait import('probe-after-build-ui');\n`),
    ['probe-after-build-ui']
  );

  const walkRepoJs = (dir, out = []) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkRepoJs(full, out);
      else if (ent.isFile() && (ent.name.endsWith('.mjs') || ent.name.endsWith('.js'))) out.push(full);
    }
    return out;
  };
  for (const sub of ['scripts', 'server', 'ui', 'tests']) {
    for (const absPath of walkRepoJs(path.join(PLUGIN_ROOT, sub))) {
      const rel = path.relative(PLUGIN_ROOT, absPath).replace(/\\/g, '/');
      const src = fs.readFileSync(absPath, 'utf8');
      const specs = findDynamicImportSpecs(`${src}\nawait import('sentinel-pkg');\n`);
      assert.ok(specs.includes('sentinel-pkg'), `findDynamicImportSpecs desynced before EOF on ${rel}`);
    }
  }

  // 4) End-to-end checkZeroExternalDependencies catches dynamic import appended after real scripts/build-ui.mjs content + template interpolation.
  const tmpRoot = useTempDir(t, 'win-explorer-doctor-dynimport-');
  fs.mkdirSync(path.join(tmpRoot, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'package.json'), JSON.stringify({ name: 'fixture' }), 'utf8');
  fs.writeFileSync(
    path.join(tmpRoot, 'scripts', 'sneaky.mjs'),
    `${buildUiSrc}\nconst sneaky = \`val:\${await import('sneaky-pkg')}\`;\n`,
    'utf8'
  );
  const res = checkZeroExternalDependencies({ rootDir: tmpRoot });
  assert.ok(
    res.issues.some((msg) => msg.includes('scripts/sneaky.mjs') && msg.includes('sneaky-pkg')),
    `Expected sneaky-pkg to be flagged, got: ${JSON.stringify(res.issues)}`
  );
});

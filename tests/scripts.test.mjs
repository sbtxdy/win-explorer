import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateDomIds, validateSharedExports, validateAppToolCalls } from '../scripts/build-ui.mjs';
import { diffRuntimeSync } from '../scripts/check-sync.mjs';
import { deployPlugin } from '../scripts/deploy.mjs';
import { checkConfigAndRulesConsistency, runDoctor } from '../scripts/doctor.mjs';
import { PLUGIN_ROOT } from '../server/paths.mjs';
import { TOOLS } from '../server/tools/index.mjs';

test('doctor checkConfigAndRulesConsistency validates real repo and catches typos or missing model-visible tools', () => {
  const realRes = checkConfigAndRulesConsistency();
  assert.deepEqual(realRes.issues, []);
  assert.equal(realRes.toolCount, TOOLS.length);
  assert.equal(realRes.modelVisibleCount, 4);

  const typoRes = checkConfigAndRulesConsistency({
    rulesText: '使用 `show_files_inline`、`ask_card`、`open_explorer_browser`、`reveal_in_explorer` 以及错误名 `show_file_typo`。',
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

test('deployPlugin and diffRuntimeSync install runtime entries cleanly into isolated directory', async () => {
  const tmpDest = fs.mkdtempSync(path.join(os.tmpdir(), 'win-explorer-deploy-'));
  try {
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
    const tmpLinkParent = fs.mkdtempSync(path.join(os.tmpdir(), 'win-explorer-junction-'));
    try {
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
    } finally {
      fs.rmSync(tmpLinkParent, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDest, { recursive: true, force: true });
  }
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
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'win-explorer-rollback-'));
  const dest = path.join(parent, 'plugin');
  fs.mkdirSync(dest);
  fs.writeFileSync(path.join(dest, 'plugin.json'), JSON.stringify({ name: 'win-explorer' }));
  fs.writeFileSync(path.join(dest, 'original.txt'), 'intact');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(from) === 'new' && to === dest) throw new Error('simulated sharing violation');
    return rename(from, to);
  });
  try {
    await assert.rejects(deployPlugin({ destDirOverride: dest, skipBuild: true, skipPs: true }), /sharing violation/);
    assert.deepEqual(fs.readdirSync(dest).sort(), ['original.txt', 'plugin.json']);
    assert.equal(fs.readFileSync(path.join(dest, 'original.txt'), 'utf8'), 'intact');
    assert.deepEqual(fs.readdirSync(parent), ['plugin']);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('deployment handles a locked installation root and rolls back a locked child', async (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'win-explorer-locked-'));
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
  try {
    const install = () => deployPlugin({ destDirOverride: dest, skipBuild: true, skipPs: true });
    await assert.rejects(install(), /sharing violation/);
    assert.deepEqual(fs.readdirSync(dest).sort(), ['legacy.js', 'plugin.json', 'server']);
    assert.equal(fs.readFileSync(path.join(dest, 'server', 'index.mjs'), 'utf8'), 'original server');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dest, 'plugin.json'))).version, 'old');
    lockChild = false;
    await install();
    assert.equal(diffRuntimeSync(PLUGIN_ROOT, dest).inSync, true);
    assert.equal(fs.existsSync(path.join(dest, 'legacy.js')), false);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

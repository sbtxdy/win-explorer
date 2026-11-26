import test from 'node:test';
import assert from 'node:assert/strict';
import { checkPowerShellHelper } from '../scripts/doctor.mjs';
import { IS_WIN } from '../server/paths.mjs';
import { WinShellWorker } from '../server/shell.mjs';

const SKIP_PS_SPAWN = !IS_WIN || process.env.WIN_EXPLORER_FAST === '1';

test('win-shell-helper.ps1 is strictly pure ASCII for Windows PowerShell 5.1 locale safety', () => {
  checkPowerShellHelper({ parseAst: false });
});

test('win-shell-helper.ps1 parses cleanly and responds to ping & get_drives on Windows', { skip: SKIP_PS_SPAWN }, async () => {
  checkPowerShellHelper({ parseAst: true });

  const worker = new WinShellWorker();
  try {
    const pingRes = await worker.send('ping');
    assert.equal(pingRes.ok, true);
    assert.equal(pingRes.compiled, true);

    const drvRes = await worker.send('get_drives');
    assert.equal(drvRes.ok, true);
    assert.ok(Array.isArray(drvRes.drives));
    assert.ok(drvRes.drives.some((d) => d.letter === 'C' && d.path === 'C:\\'));

    const clipRes = await worker.send('get_clipboard_files', { imageDir: '' });
    assert.equal(clipRes.ok, true);
    assert.ok(['files', 'image', 'text', 'empty'].includes(clipRes.kind));
    assert.ok(Array.isArray(clipRes.paths));

    await assert.rejects(() => worker.send('unknown_action_xyz'), /Unknown action/);
    await assert.rejects(() => worker.send('copy_file', { paths: [] }), /No paths provided/);
    await assert.rejects(
      () => worker.send('copy_file', { paths: ['C:\\__win_explorer_nonexistent_path_xyz__'] }),
      /Path does not exist/
    );
  } finally {
    worker.dispose();
  }
});

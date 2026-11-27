import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { checkPowerShellHelper } from '../scripts/doctor.mjs';
import { IS_WIN, PLUGIN_ROOT } from '../server/paths.mjs';
import { WinShellWorker } from '../server/shell.mjs';

const SKIP_PS_SPAWN = !IS_WIN || process.env.WIN_EXPLORER_FAST === '1';
const ONE_PX_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64'
);

test('win-shell-helper.ps1 is strictly pure ASCII for Windows PowerShell 5.1 locale safety', () => {
  checkPowerShellHelper({ parseAst: false });
  const ps1 = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'win-shell-helper.ps1'), 'utf8');
  assert.equal(ps1.includes('Microsoft.VisualBasic'), false, 'must use Win32 IFileOperation instead of VB FileSystem');
  assert.equal(ps1.includes('Format-GitBashCdArg'), true, 'Git Bash launch must quote --cd argument via helper');
  assert.equal(
    ps1.includes('Format-RecycleFailureMessage'),
    true,
    'recycle_items must format failure messages with partial-progress helper'
  );
  assert.equal(
    ps1.includes('Start-Process'),
    false,
    'win-shell-helper.ps1 must use Win32 ShellExecuteW instead of PowerShell 5.1 Start-Process (which breaks [ ] wildcard paths)'
  );
  assert.equal(
    ps1.includes('GetDriveTypeW(root) != DRIVE_FIXED'),
    true,
    'RecycleItem must enforce DRIVE_FIXED whitelist to avoid permanent deletion on removable/RAMDisk volumes'
  );
});

test('Format-RecycleFailureMessage includes already-moved count only on partial batch failure', { skip: SKIP_PS_SPAWN }, () => {
  const ps1 = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'win-shell-helper.ps1'), 'utf8');
  const fnMatch = ps1.match(/function Format-RecycleFailureMessage\([\s\S]*?\n\}/);
  assert.ok(fnMatch, 'Format-RecycleFailureMessage definition must exist in win-shell-helper.ps1');

  const probeScript = [
    "$ErrorActionPreference = 'Stop'",
    fnMatch[0],
    '@(',
    '  (Format-RecycleFailureMessage "HRESULT 0x80070020, aborted=False" "C:\\tmp\\locked.txt" 0),',
    '  (Format-RecycleFailureMessage "HRESULT 0x80070020, aborted=False" "C:\\tmp\\locked.txt" 2),',
    '  (Format-RecycleFailureMessage "item still exists" "C:\\tmp\\locked.txt" 1)',
    ') | ConvertTo-Json -Compress',
  ].join('\n');

  const res = spawnSync(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', probeScript],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 }
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.deepEqual(JSON.parse(res.stdout.trim()), [
    'Failed to move to Recycle Bin (HRESULT 0x80070020, aborted=False): C:\\tmp\\locked.txt',
    'Failed to move to Recycle Bin (already moved 2, HRESULT 0x80070020, aborted=False): C:\\tmp\\locked.txt',
    'Failed to move to Recycle Bin (already moved 1, item still exists): C:\\tmp\\locked.txt',
  ]);
});

test('Format-GitBashCdArg keeps spaces and drive roots intact under Win32 CommandLineToArgvW', { skip: SKIP_PS_SPAWN }, () => {
  const ps1 = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'win-shell-helper.ps1'), 'utf8');
  const fnMatch = ps1.match(/function Format-GitBashCdArg\([\s\S]*?\n\}/);
  assert.ok(fnMatch, 'Format-GitBashCdArg definition must exist in win-shell-helper.ps1');

  const probeScript = [
    "$ErrorActionPreference = 'Stop'",
    fnMatch[0],
    `Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ArgvProbe {
    [DllImport("shell32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CommandLineToArgvW(string lpCmdLine, out int pNumArgs);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr hMem);
    public static string[] Split(string cmdLine) {
        int argc;
        IntPtr argv = CommandLineToArgvW(cmdLine, out argc);
        if (argv == IntPtr.Zero) throw new Exception("CommandLineToArgvW failed");
        try {
            string[] res = new string[argc];
            for (int i = 0; i < argc; i++) {
                res[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, i * IntPtr.Size));
            }
            return res;
        } finally {
            LocalFree(argv);
        }
    }
}
'@`,
    "$inputs = @('C:\\Program Files\\My Project\\Sub Dir', 'C:\\Program Files\\My Project\\Sub Dir\\', 'C:\\', '\\\\server\\share\\dir with space\\')",
    '$results = foreach ($d in $inputs) { $arg = Format-GitBashCdArg $d; @{ dir = $d; arg = $arg; argv = @([ArgvProbe]::Split("git-bash.exe " + $arg)) } }',
    '$results | ConvertTo-Json -Compress -Depth 4',
  ].join('\n');

  const res = spawnSync(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', probeScript],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 }
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const parsed = JSON.parse(res.stdout.trim());
  assert.deepEqual(
    parsed.map((item) => item.argv),
    [
      ['git-bash.exe', '--cd=C:\\Program Files\\My Project\\Sub Dir'],
      ['git-bash.exe', '--cd=C:\\Program Files\\My Project\\Sub Dir'],
      ['git-bash.exe', '--cd=C:\\'],
      ['git-bash.exe', '--cd=\\\\server\\share\\dir with space'],
    ]
  );
});

test('win-shell-helper.ps1 parses cleanly and responds to ping, get_drives, make_image_thumb & guards on Windows', { skip: SKIP_PS_SPAWN }, async () => {
  checkPowerShellHelper({ parseAst: true });

  const worker = new WinShellWorker();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-explorer-ps-'));
  let locker = null;
  try {
    const pingRes = await worker.send('ping');
    assert.equal(pingRes.ok, true);
    assert.equal(pingRes.compiled, true);

    const drvRes = await worker.send('get_drives');
    assert.equal(drvRes.ok, true);
    assert.ok(Array.isArray(drvRes.drives));
    const cDrive = drvRes.drives.find((d) => d.letter === 'C' && d.path === 'C:\\');
    assert.ok(cDrive);
    assert.equal(typeof cDrive.label, 'string');

    const samplePng = path.join(tmpDir, 'sample.png');
    fs.writeFileSync(samplePng, ONE_PX_PNG);
    const thumbRes = await worker.send('make_image_thumb', { path: samplePng, maxDim: 128 });
    assert.equal(thumbRes.ok, true);
    assert.ok(thumbRes.dataUrl.startsWith('data:image/'));
    assert.equal(thumbRes.origWidth, 1);
    assert.equal(thumbRes.origHeight, 1);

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
    await assert.rejects(
      () => worker.send('recycle_items', { paths: ['C:\\'] }),
      /Refusing to recycle root/
    );
    await assert.rejects(
      () => worker.send('recycle_items', { paths: ['\\\\localhost\\share\\demo.txt'] }),
      /Refusing to recycle network/
    );
    const activeLetters = new Set(drvRes.drives.map((d) => String(d.letter || '').toUpperCase()));
    const nonFixedLetter = ['Q', 'W', 'Y', 'X', 'V', 'U', 'T', 'S', 'R', 'P'].find((l) => !activeLetters.has(l));
    if (nonFixedLetter) {
      await assert.rejects(
        () => worker.send('recycle_items', { paths: [`${nonFixedLetter}:\\demo.txt`] }),
        /Refusing to recycle non-fixed drive path/
      );
    }

    // Locked file must fail quickly via IFileOperation (FOF_NOERRORUI) without popping a blocking dialog.
    const lockedFile = path.join(tmpDir, 'locked.txt');
    fs.writeFileSync(lockedFile, 'locked', 'utf8');
    locker = spawn(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$fs = [System.IO.File]::Open($env:LOCK_TARGET, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); Write-Output READY; Start-Sleep -Seconds 30; $fs.Close()',
      ],
      { env: { ...process.env, LOCK_TARGET: lockedFile }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );
    await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('locker timed out')), 8000);
      locker.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('READY')) {
          clearTimeout(timer);
          resolve();
        }
      });
      locker.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const startMs = Date.now();
    await assert.rejects(
      () => worker.send('recycle_items', { paths: [lockedFile] }, 8000),
      /Failed to move to Recycle Bin/
    );
    assert.ok(Date.now() - startMs < 6000, 'locked file recycle should fail promptly without modal dialog');
    assert.equal(fs.existsSync(lockedFile), true, 'locked file must remain intact');

    // Worker must still be responsive immediately after a failed recycle.
    const pingAfter = await worker.send('ping');
    assert.equal(pingAfter.ok, true);
  } finally {
    if (locker && !locker.killed) {
      try {
        locker.kill();
      } catch {
        // Ignore cleanup kill errors.
      }
    }
    worker.dispose();
    // Retry cleanup briefly in case locker handle is closing.
    for (let i = 0; i < 10; i += 1) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  }
});

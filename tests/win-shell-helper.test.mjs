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
  assert.equal(
    ps1.includes('IFileOperationProgressSink') && ps1.includes('TSF_DELETE_RECYCLE_IF_POSSIBLE'),
    true,
    'RecycleItem must attach IFileOperationProgressSink checking TSF_DELETE_RECYCLE_IF_POSSIBLE fail-closed'
  );
  assert.equal(
    ps1.includes('Focus-ExplorerFolderWithRetry'),
    true,
    'Explorer reveal/open must short-poll newly spawned Explorer windows for foreground focus'
  );
  assert.equal(
    ps1.includes("Get-Command 'wt.exe' -CommandType Application"),
    true,
    'Start-WtInDir must constrain Get-Command to Application'
  );
});

test('RecycleOnlyProgressSink aborts permanent deletion in live Win32 IFileOperation without deleting target file', { skip: SKIP_PS_SPAWN }, () => {
  const ps1 = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'win-shell-helper.ps1'), 'utf8');
  const codeMatch = ps1.match(/\$code = @'\r?\n([\s\S]*?)\r?\n'@/);
  assert.ok(codeMatch, 'C# interop block must exist in win-shell-helper.ps1');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-explorer-sink-'));
  const victim = path.join(tmpDir, 'do-not-permanently-delete.txt');
  fs.writeFileSync(victim, 'precious data', 'utf8');

  try {
    const probeScript = [
      "$ErrorActionPreference = 'Stop'",
      `$code = @'\n${codeMatch[1]}\n
public static class PermanentDeleteProbe {
    public static int[] RunWithoutAllowUndo(string targetPath, out bool aborted, out bool blocked) {
        aborted = false;
        blocked = false;
        Guid clsid = new Guid("3ad05575-8857-4850-9277-11b85bdb8e09");
        Guid iidItem = new Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe");
        IFileOperation fileOp = null;
        IShellItem item = null;
        RecycleOnlyProgressSink sink = new RecycleOnlyProgressSink();
        uint cookie = 0;
        bool advised = false;
        try {
            fileOp = (IFileOperation)Activator.CreateInstance(Type.GetTypeFromCLSID(clsid, true));
            uint flags = WinExplorerNative.FOF_SILENT | WinExplorerNative.FOF_NOCONFIRMATION | WinExplorerNative.FOF_NOERRORUI | WinExplorerNative.FOFX_EARLYFAILURE;
            int setHr = fileOp.SetOperationFlags(flags);
            int advHr = fileOp.Advise(sink, out cookie);
            advised = advHr >= 0;
            int itemHr = WinExplorerNative.SHCreateItemFromParsingName(targetPath, IntPtr.Zero, ref iidItem, out item);
            int delHr = fileOp.DeleteItem(item, IntPtr.Zero);
            int perfHr = fileOp.PerformOperations();
            fileOp.GetAnyOperationsAborted(out aborted);
            blocked = sink.PermanentDeleteBlocked;
            return new int[] { setHr, advHr, itemHr, delHr, perfHr };
        } finally {
            if (advised && fileOp != null) { try { fileOp.Unadvise(cookie); } catch {} }
            if (item != null && Marshal.IsComObject(item)) { try { Marshal.FinalReleaseComObject(item); } catch {} }
            if (fileOp != null && Marshal.IsComObject(fileOp)) { try { Marshal.FinalReleaseComObject(fileOp); } catch {} }
        }
    }
}
'@`,
      'Add-Type -TypeDefinition $code -Language CSharp',
      '$unitSink = New-Object RecycleOnlyProgressSink',
      '$hrAllowed = $unitSink.PreDeleteItem([RecycleOnlyProgressSink]::TSF_DELETE_RECYCLE_IF_POSSIBLE, [IntPtr]::Zero)',
      '$blockedBefore = $unitSink.PermanentDeleteBlocked',
      '$hrBlocked = $unitSink.PreDeleteItem(0, [IntPtr]::Zero)',
      '$blockedAfter = $unitSink.PermanentDeleteBlocked',
      '$aborted = $false',
      '$liveBlocked = $false',
      '$hrs = [PermanentDeleteProbe]::RunWithoutAllowUndo($env:VICTIM_PATH, [ref]$aborted, [ref]$liveBlocked)',
      '@{ hrAllowed = $hrAllowed; blockedBefore = $blockedBefore; hrBlocked = $hrBlocked; blockedAfter = $blockedAfter; setHr = $hrs[0]; advHr = $hrs[1]; itemHr = $hrs[2]; delHr = $hrs[3]; perfHr = $hrs[4]; aborted = $aborted; liveBlocked = $liveBlocked } | ConvertTo-Json -Compress',
    ].join('\n');

    const res = spawnSync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', probeScript],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 20000,
        env: { ...process.env, VICTIM_PATH: victim },
      }
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.hrAllowed, 0);
    assert.equal(parsed.blockedBefore, false);
    assert.ok(parsed.hrBlocked < 0);
    assert.equal(parsed.blockedAfter, true);
    assert.equal(parsed.setHr, 0);
    assert.equal(parsed.advHr, 0);
    assert.equal(parsed.itemHr, 0);
    assert.equal(parsed.delHr, 0);
    assert.equal(parsed.liveBlocked, true, 'live IFileOperation must invoke PreDeleteItem and detect missing TSF_DELETE_RECYCLE_IF_POSSIBLE');
    assert.ok(parsed.perfHr < 0 || parsed.aborted === true, 'live IFileOperation must abort when sink vetoes permanent delete');
    assert.equal(fs.existsSync(victim), true, 'target file must remain intact on disk when permanent delete is blocked');
    assert.equal(fs.readFileSync(victim, 'utf8'), 'precious data');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'win-explorer-ps-')));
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

    // Extended long paths (>=260 chars with \\?\ prefix) work across thumb, copy_file, clipboard read, and recycle guards.
    const seg = 'longseg_'.repeat(10);
    const deepDir = path.join(tmpDir, seg, seg, seg);
    const extDeepDir = `\\\\?\\${deepDir}`;
    fs.mkdirSync(extDeepDir, { recursive: true });
    const longPng = path.join(deepDir, 'long-image.png');
    const extLongPng = `\\\\?\\${longPng}`;
    fs.writeFileSync(extLongPng, ONE_PX_PNG);
    assert.ok(longPng.length >= 260, `expected >=260 char path, got ${longPng.length}`);

    const longThumb = await worker.send('make_image_thumb', { path: extLongPng, maxDim: 128 });
    assert.equal(longThumb.ok, true);
    assert.ok(longThumb.dataUrl.startsWith('data:image/'));

    const longCopy = await worker.send('copy_file', { paths: [extLongPng] });
    assert.equal(longCopy.ok, true);
    assert.equal(longCopy.count, 1);
    assert.equal(longCopy.skipped, 0);
    assert.equal(longCopy.paths[0].toLowerCase(), longPng.toLowerCase());

    const longClip = await worker.send('get_clipboard_files', { imageDir: '' });
    assert.equal(longClip.ok, true);
    assert.equal(longClip.kind, 'files');
    assert.equal(longClip.paths[0].toLowerCase(), longPng.toLowerCase());

    // Extended UNC and Volume device paths must remain fail-closed in recycle_items.
    await assert.rejects(
      () => worker.send('recycle_items', { paths: ['\\\\?\\UNC\\localhost\\share\\demo.txt'] }),
      /Refusing to recycle network/
    );
    await assert.rejects(
      () => worker.send('recycle_items', { paths: ['\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\demo.txt'] }),
      /Refusing to recycle non-fixed drive path/
    );

    // Local fixed-drive \\?\ long path must NOT be misclassified as a network path.
    const missingExtLong = `\\\\?\\${path.join(deepDir, 'does-not-exist-long.txt')}`;
    const missingRecycleRes = await worker.send('recycle_items', { paths: [missingExtLong] });
    assert.equal(missingRecycleRes.ok, true);
    assert.equal(missingRecycleRes.count, 0);
    assert.equal(missingRecycleRes.skipped, 1);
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
        fs.rmSync(`\\\\?\\${tmpDir}`, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  }
});

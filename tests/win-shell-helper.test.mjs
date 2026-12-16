import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { checkPowerShellHelper } from '../scripts/doctor.mjs';
import { IS_WIN, PLUGIN_ROOT } from '../server/paths.mjs';
import { WinShellWorker, pickLocalFiles } from '../server/shell.mjs';
import { ONE_PX_PNG, makeTempDir } from './helpers/fixtures.mjs';

const SKIP_PS_SPAWN = !IS_WIN || process.env.WIN_EXPLORER_FAST === '1';

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeSolid1BitPng(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 1; // 1-bit grayscale
  ihdr[9] = 0;
  const rowBytes = 1 + Math.ceil(width / 8);
  const raw = Buffer.alloc(rowBytes * height);
  const idat = zlib.deflateSync(raw, { level: 1 });
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

test('win-shell-helper.ps1 is strictly pure ASCII for Windows PowerShell 5.1 locale safety', () => {
  checkPowerShellHelper({ parseAst: false });
  const ps1 = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'win-shell-helper.ps1'), 'utf8');
  assert.equal(ps1.includes('Microsoft.VisualBasic'), false, 'must use Win32 IFileOperation instead of VB FileSystem');
  assert.equal(ps1.includes('Format-GitBashCdArg'), true, 'Git Bash launch must quote --cd argument via helper');
  assert.equal(
    ps1.includes('Start-Process'),
    false,
    'win-shell-helper.ps1 must use Win32 ShellExecuteExW instead of PowerShell 5.1 Start-Process (which breaks [ ] wildcard paths)'
  );
  assert.equal(
    ps1.includes('ShellExecuteExW') && ps1.includes('SEE_MASK_FLAG_NO_UI'),
    true,
    'win-shell-helper.ps1 must invoke ShellExecuteExW with SEE_MASK_FLAG_NO_UI'
  );
  assert.equal(
    ps1.includes('SHOpenWithDialog') && ps1.includes('ApartmentState.STA'),
    true,
    'win-shell-helper.ps1 must launch SHOpenWithDialog on a dedicated background STA thread'
  );
  assert.equal(
    ps1.includes('rundll32.exe'),
    false,
    'win-shell-helper.ps1 must not invoke rundll32.exe'
  );
  assert.equal(ps1.includes('SHGetKnownFolderPath'), true, 'must resolve Windows known folders via SHGetKnownFolderPath');
  assert.equal(ps1.includes('DRIVE_CDROM'), true, 'ListDrivesCompact must support DRIVE_CDROM');
  assert.equal(ps1.includes('Preferred DropEffect'), true, 'WriteClipboardDropFiles must write Preferred DropEffect');
  assert.equal(ps1.includes('HWND_MESSAGE'), true, 'clipboard operations must use a hidden HWND_MESSAGE owner window');
  assert.equal(ps1.includes('Find-WtExe') && ps1.includes('Find-PwshExe'), true, 'must probe wt.exe and pwsh.exe install paths');
  assert.equal(ps1.includes('Invoke-ApplyExifOrientation'), true, 'make_image_thumb must normalize EXIF orientation');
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
    ps1.includes("Get-Command 'wt.exe' -CommandType Application"),
    true,
    'Start-WtInDir must constrain Get-Command to Application'
  );
  assert.equal(ps1.includes('SetThreadErrorMode'), true, 'must suppress critical error dialogs on STA startup');
  assert.equal(ps1.includes('StartParentWatchdog'), true, 'must support parent-process exit watchdog');
  assert.equal(ps1.includes('IsCloudPlaceholder'), true, 'must guard OneDrive cloud-only placeholders before opening files');
  assert.equal(ps1.includes('is_cloud_placeholder'), true, 'must expose is_cloud_placeholder action');
  assert.equal(ps1.includes('Windows.Data.Pdf'), false, 'WinRT PDF renderer must be removed from win-shell-helper.ps1');
  assert.equal(ps1.includes('render_pdf_page'), false, 'render_pdf_page action must be removed from win-shell-helper.ps1');
  assert.equal(ps1.includes('FileShare.Delete'), true, 'OpenFileRead must include FileShare.Delete');
  assert.equal(ps1.includes('GetShortPathNameW'), true, 'ToShellPath must support 8.3 short-path fallback for >=260 paths');
  assert.equal(ps1.includes('ILFindLastID') && ps1.includes('RevealItems'), true, 'reveal must support multi-file SHOpenFolderAndSelectItems via ILFindLastID');
  assert.equal(ps1.includes('Copy-ImageFileToClipboard') && ps1.includes("if ($action -eq 'copy_image')"), true, 'must expose copy_image action');
  assert.equal(ps1.includes("'pasted-'"), true, 'Save-ClipboardPngBytes must support pasted-YYYYMMDD-HHMMSS.png naming');
  assert.equal(ps1.includes('RmStartSession') && ps1.includes('RmGetList') && ps1.includes('RmEndSession'), true, 'must bind rstrtmgr.dll Restart Manager APIs');
  assert.equal(ps1.includes('IShellItemImageFactory') && ps1.includes('MakeShellThumbnailPng'), true, 'must bind IShellItemImageFactory for system thumbnails');
  assert.equal(ps1.includes('GetClipboardSequenceNumber') && ps1.includes('ms-screenclip:'), true, 'must expose clipboard sequence number and ms-screenclip: launcher');
  assert.equal(ps1.includes('Windows.Media.Ocr.OcrEngine'), true, 'must support Windows.Media.Ocr offline OCR');
  assert.equal(ps1.includes('Windows.ApplicationModel.DataTransfer.Clipboard'), true, 'must support WinRT clipboard history');
  assert.equal(ps1.includes('$MaxClipboardTextChars = 65536'), true, 'must define shared 64 KiB clipboard text cap');
  assert.equal(ps1.includes('function Limit-ClipboardText'), true, 'must enforce shared Limit-ClipboardText cap helper');
  assert.equal(ps1.includes('WScript.Shell') && ps1.includes("if ($action -eq 'resolve_lnk')"), true, 'must support .lnk shortcut resolution');
});

test('RecycleOnlyProgressSink aborts permanent deletion in live Win32 IFileOperation without deleting target file', { skip: SKIP_PS_SPAWN }, () => {
  const ps1 = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'win-shell-helper.ps1'), 'utf8');
  const codeMatch = ps1.match(/\$code = @'\r?\n([\s\S]*?)\r?\n'@/);
  assert.ok(codeMatch, 'C# interop block must exist in win-shell-helper.ps1');

  const tmpDir = makeTempDir('win-explorer-sink-');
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
      'Add-Type -TypeDefinition $code -Language CSharp -ReferencedAssemblies System.Drawing',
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

    const probeFile = path.join(tmpDir, 'recycle-sink-probe.ps1');
    fs.writeFileSync(probeFile, probeScript, 'utf8');
    const res = spawnSync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', probeFile],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 20000,
        env: { ...process.env, VICTIM_PATH: victim },
      }
    );
    assert.equal(res.status, 0, res.stderr || res.stdout || (res.error ? res.error.message : 'spawnSync failed'));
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

test('Format-WtArgs keeps spaces, drive roots, semicolons, CJK, and UNC paths intact under Win32 CommandLineToArgvW', { skip: SKIP_PS_SPAWN }, () => {
  const ps1 = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'win-shell-helper.ps1'), 'utf8');
  const fnMatch = ps1.match(/function Format-WtArgs\([\s\S]*?\n\}/);
  assert.ok(fnMatch, 'Format-WtArgs definition must exist in win-shell-helper.ps1');

  const cases = [
    { dir: 'C:\\Program Files\\My Project\\Sub Dir', expected: 'C:\\Program Files\\My Project\\Sub Dir' },
    { dir: 'C:\\Program Files\\My Project\\Sub Dir\\', expected: 'C:\\Program Files\\My Project\\Sub Dir' },
    { dir: 'C:\\', expected: 'C:\\' },
    { dir: 'C:', expected: 'C:\\' },
    { dir: 'C:\\\\', expected: 'C:\\' },
    { dir: 'D:\\repo;v2\\中文目录\\', expected: 'D:\\repo\\;v2\\中文目录' },
    { dir: '\\\\server\\share\\dir with;semi\\', expected: '\\\\server\\share\\dir with\\;semi' },
  ];
  const encodedCases = Buffer.from(JSON.stringify(cases.map((c) => c.dir)), 'utf8').toString('base64');

  const probeScript = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    fnMatch[0],
    `Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WtArgvProbe {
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
    `$inputs = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedCases}')) | ConvertFrom-Json`,
    '$results = foreach ($mode in @("new_window", "new_tab")) {',
    '  foreach ($d in $inputs) {',
    '    $arg = Format-WtArgs $d $mode',
    '    @{ mode = $mode; dir = $d; arg = $arg; argv = @([WtArgvProbe]::Split("wt.exe " + $arg)) }',
    '  }',
    '}',
    '$results | ConvertTo-Json -Compress -Depth 4',
  ].join('\n');

  const res = spawnSync(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', probeScript],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 }
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const parsed = JSON.parse(res.stdout.trim());
  const expectedArgvs = [
    ...cases.map((c) => ['wt.exe', '-d', c.expected]),
    ...cases.map((c) => ['wt.exe', '-w', '0', 'nt', '-d', c.expected]),
  ];
  assert.deepEqual(parsed.map((item) => item.argv), expectedArgvs);
});

test('win-shell-helper.ps1 parses cleanly and responds to ping, get_drives, make_image_thumb & guards on Windows', { skip: SKIP_PS_SPAWN }, async () => {
  checkPowerShellHelper({ parseAst: true });

  const worker = new WinShellWorker();
  const tmpDir = fs.realpathSync.native(makeTempDir('win-explorer-ps-'));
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
    assert.ok(drvRes.knownFolders && typeof drvRes.knownFolders === 'object', 'get_drives must include knownFolders');
    assert.equal(typeof drvRes.knownFolders.desktop, 'string');
    assert.equal(typeof drvRes.knownFolders.downloads, 'string');
    assert.equal(typeof drvRes.knownFolders.documents, 'string');
    for (const folderPath of [
      drvRes.knownFolders.desktop,
      drvRes.knownFolders.downloads,
      drvRes.knownFolders.documents,
    ]) {
      if (folderPath) {
        assert.equal(path.isAbsolute(folderPath), true, `knownFolder path must be absolute: ${folderPath}`);
      }
    }
    assert.ok(
      drvRes.knownFolders.desktop || drvRes.knownFolders.downloads || drvRes.knownFolders.documents,
      'at least one Windows known folder should resolve to a non-empty path'
    );

    const samplePng = path.join(tmpDir, 'sample.png');
    fs.writeFileSync(samplePng, ONE_PX_PNG);
    const thumbRes = await worker.send('make_image_thumb', { path: samplePng, maxDim: 128 });
    assert.equal(thumbRes.ok, true);
    assert.ok(thumbRes.dataUrl.startsWith('data:image/'));
    assert.equal(thumbRes.origWidth, 1);
    assert.equal(thumbRes.origHeight, 1);

    const hugePng = path.join(tmpDir, 'huge-9000x9000.png');
    fs.writeFileSync(hugePng, makeSolid1BitPng(9000, 9000));
    const hugeStart = Date.now();
    await assert.rejects(
      () => worker.send('make_image_thumb', { path: hugePng, maxDim: 128 }),
      /Image dimensions exceed safety limit: 9000x9000/
    );
    assert.ok(Date.now() - hugeStart < 3000, 'oversized pixel guard must reject before GDI+ DrawImage');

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
    const copiedLongPath = longCopy.paths[0];
    const resolvedLongCopy = fs.realpathSync
      .native(copiedLongPath.length >= 260 ? `\\\\?\\${copiedLongPath}` : copiedLongPath)
      .replace(/^\\\\\?\\/, '');
    assert.equal(resolvedLongCopy.toLowerCase(), longPng.toLowerCase());

    const longClip = await worker.send('get_clipboard_files', { imageDir: '' });
    assert.equal(longClip.ok, true);
    assert.equal(longClip.kind, 'files');
    assert.equal(longClip.paths[0].toLowerCase(), copiedLongPath.toLowerCase());

    // Multi-file copy_file with Unicode filename and copy_text / empty clear round-trips.
    const unicodeFile = path.join(tmpDir, '测试文件.txt');
    fs.writeFileSync(unicodeFile, 'hello', 'utf8');
    const multiCopy = await worker.send('copy_file', { paths: [samplePng, unicodeFile] });
    assert.equal(multiCopy.ok, true);
    assert.equal(multiCopy.count, 2);
    const multiClip = await worker.send('get_clipboard_files', { imageDir: '' });
    assert.equal(multiClip.ok, true);
    assert.equal(multiClip.kind, 'files');
    assert.deepEqual(
      multiClip.paths.map((p) => p.toLowerCase()),
      [samplePng.toLowerCase(), unicodeFile.toLowerCase()]
    );

    const textPayload = 'win-explorer 剪贴板测试 123';
    const textCopy = await worker.send('copy_text', { text: textPayload });
    assert.equal(textCopy.ok, true);
    const textClip = await worker.send('get_clipboard_files', { imageDir: '' });
    assert.equal(textClip.ok, true);
    assert.equal(textClip.kind, 'text');
    assert.equal(textClip.text, textPayload);

    // Rich-text clipboard (UnicodeText + Bitmap preview): preferText=true returns text without saving PNG, while default saves image.
    const pastedDir = path.join(tmpDir, 'pasted-rich');
    const seedRichClipboard = (textValue, includeDropFile = '') => {
      const seedScript = [
        "$ErrorActionPreference = 'Stop'",
        'Add-Type -AssemblyName System.Windows.Forms',
        'Add-Type -AssemblyName System.Drawing',
        '$bmp = New-Object System.Drawing.Bitmap(4, 4)',
        '$data = New-Object System.Windows.Forms.DataObject',
        '$data.SetData([System.Windows.Forms.DataFormats]::Bitmap, $true, $bmp)',
        'if ($null -ne $env:CLIP_TEXT) { $data.SetData([System.Windows.Forms.DataFormats]::UnicodeText, $false, $env:CLIP_TEXT) }',
        'if ($env:CLIP_DROP) { $col = New-Object System.Collections.Specialized.StringCollection; [void]$col.Add($env:CLIP_DROP); $data.SetFileDropList($col) }',
        '[System.Windows.Forms.Clipboard]::SetDataObject($data, $true, 8, 80)',
        '$bmp.Dispose()',
      ].join('\n');
      const res = spawnSync(
        'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', seedScript],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 15000,
          env: { ...process.env, CLIP_TEXT: textValue, CLIP_DROP: includeDropFile },
        }
      );
      assert.equal(res.status, 0, res.stderr || res.stdout);
    };

    seedRichClipboard('Excel 单元格内容');
    const richPrefText = await worker.send('get_clipboard_files', { imageDir: pastedDir, preferText: true });
    assert.equal(richPrefText.ok, true);
    assert.equal(richPrefText.kind, 'text');
    assert.equal(richPrefText.text, 'Excel 单元格内容');
    assert.equal(fs.existsSync(pastedDir), false, 'preferText=true must not write preview bitmap to disk');

    const richDefault = await worker.send('get_clipboard_files', { imageDir: pastedDir });
    assert.equal(richDefault.ok, true);
    assert.equal(richDefault.kind, 'image');
    assert.equal(richDefault.paths.length, 1);
    assert.equal(fs.existsSync(richDefault.paths[0]), true);

    // Pure screenshot with whitespace-only UnicodeText still resolves as image even when preferText=true.
    seedRichClipboard('   \t\r\n  ');
    const blankTextImg = await worker.send('get_clipboard_files', { imageDir: pastedDir, preferText: true });
    assert.equal(blankTextImg.ok, true);
    assert.equal(blankTextImg.kind, 'image');
    assert.equal(blankTextImg.paths.length, 1);

    // FileDrop still takes precedence over UnicodeText even when preferText=true.
    seedRichClipboard('ignored caption', samplePng);
    const dropWithText = await worker.send('get_clipboard_files', { imageDir: pastedDir, preferText: true });
    assert.equal(dropWithText.ok, true);
    assert.equal(dropWithText.kind, 'files');
    assert.equal(dropWithText.paths[0].toLowerCase(), samplePng.toLowerCase());

    // Held clipboard lock (with active content) must fail within bounded retry window (~0.6-1.5s) instead of 6-12s multiplication.
    const clipLocker = spawn(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-STA',
        '-Command',
        "Add-Type -AssemblyName System.Windows.Forms; Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class ClipHold { [DllImport(\"user32.dll\", SetLastError=true)] public static extern bool OpenClipboard(IntPtr h); [DllImport(\"user32.dll\")] public static extern bool CloseClipboard(); }'; $f = New-Object System.Windows.Forms.Form; $h = $f.Handle; if ([ClipHold]::OpenClipboard($h)) { Write-Output HELD; Start-Sleep -Seconds 8; [ClipHold]::CloseClipboard() | Out-Null } else { Write-Output BUSY }; $f.Dispose()",
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );
    try {
      const holdState = await new Promise((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error('clipLocker timed out')), 8000);
        clipLocker.stdout.on('data', (chunk) => {
          out += chunk.toString('utf8');
          if (out.includes('HELD') || out.includes('BUSY')) {
            clearTimeout(timer);
            resolve(out.includes('HELD') ? 'HELD' : 'BUSY');
          }
        });
        clipLocker.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      if (holdState === 'HELD') {
        const t0 = Date.now();
        await assert.rejects(
          () => worker.send('copy_file', { paths: [samplePng] }, 5000),
          /Clipboard is busy/i
        );
        const copyFileElapsed = Date.now() - t0;
        assert.ok(copyFileElapsed < 2500, `locked copy_file must fail promptly (<2.5s), took ${copyFileElapsed}ms`);

        const t1 = Date.now();
        await assert.rejects(() => worker.send('copy_text', { text: 'blocked' }, 5000));
        const copyTextElapsed = Date.now() - t1;
        assert.ok(copyTextElapsed < 3000, `locked copy_text must fail promptly (<3s), took ${copyTextElapsed}ms`);

        const t2 = Date.now();
        await assert.rejects(
          () => worker.send('get_clipboard_files', { imageDir: '' }, 5000),
          /Clipboard is busy/i
        );
        const getClipElapsed = Date.now() - t2;
        assert.ok(getClipElapsed < 2500, `locked get_clipboard_files must fail promptly (<2.5s), took ${getClipElapsed}ms`);
      }
    } finally {
      if (!clipLocker.killed) {
        try { clipLocker.kill(); } catch {}
      }
    }

    // Empty copy_text clears clipboard cleanly once the lock is released.
    const clearCopy = await worker.send('copy_text', { text: '' });
    assert.equal(clearCopy.ok, true);
    const emptyClip = await worker.send('get_clipboard_files', { imageDir: '' });
    assert.equal(emptyClip.ok, true);
    assert.equal(emptyClip.kind, 'empty');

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

test('is_cloud_placeholder checks normal, lexical .., missing, and >=260 long paths on Windows', { skip: SKIP_PS_SPAWN }, async () => {
  const worker = new WinShellWorker();
  const tmpDir = fs.realpathSync.native(makeTempDir('win-explorer-cloud-live-'));
  try {
    const normalFile = path.join(tmpDir, 'normal.txt');
    fs.writeFileSync(normalFile, 'local content', 'utf8');

    const normalRes = await worker.send('is_cloud_placeholder', { path: normalFile }, 5000);
    assert.equal(normalRes.ok, true);
    assert.equal(normalRes.action, 'is_cloud_placeholder');
    assert.equal(normalRes.isCloudPlaceholder, false);

    // Lexical .. path resolves cleanly without opening file content or leaking handles.
    const dotDotPath = path.join(tmpDir, 'sub', '..', 'normal.txt');
    const dotDotRes = await worker.send('is_cloud_placeholder', { path: dotDotPath }, 5000);
    assert.equal(dotDotRes.ok, true);
    assert.equal(dotDotRes.action, 'is_cloud_placeholder');
    assert.equal(dotDotRes.isCloudPlaceholder, false);

    // Non-existent path returns false rather than throwing.
    const missingRes = await worker.send('is_cloud_placeholder', { path: path.join(tmpDir, 'missing.txt') }, 5000);
    assert.equal(missingRes.ok, true);
    assert.equal(missingRes.action, 'is_cloud_placeholder');
    assert.equal(missingRes.isCloudPlaceholder, false);

    // Long path (>=260 chars, both \\?\ extended and plain / lexical ..) returns false cleanly.
    const seg = 'cloudseg_'.repeat(10);
    const deepDir = path.join(tmpDir, seg, seg, seg);
    const extDeepDir = `\\\\?\\${deepDir}`;
    fs.mkdirSync(extDeepDir, { recursive: true });
    const longFile = path.join(deepDir, 'long-doc.txt');
    const extLongFile = `\\\\?\\${longFile}`;
    assert.ok(longFile.length >= 260, `expected >=260 char path, got ${longFile.length}`);
    fs.writeFileSync(extLongFile, 'long local content', 'utf8');

    const extLongRes = await worker.send('is_cloud_placeholder', { path: extLongFile }, 5000);
    assert.equal(extLongRes.ok, true);
    assert.equal(extLongRes.action, 'is_cloud_placeholder');
    assert.equal(extLongRes.isCloudPlaceholder, false);

    const rawLongRes = await worker.send('is_cloud_placeholder', { path: longFile }, 5000);
    assert.equal(rawLongRes.ok, true);
    assert.equal(rawLongRes.action, 'is_cloud_placeholder');
    assert.equal(rawLongRes.isCloudPlaceholder, false);

    const dotDotLongPath = path.join(deepDir, 'nested', '..', 'long-doc.txt');
    const dotDotLongRes = await worker.send('is_cloud_placeholder', { path: dotDotLongPath }, 5000);
    assert.equal(dotDotLongRes.ok, true);
    assert.equal(dotDotLongRes.action, 'is_cloud_placeholder');
    assert.equal(dotDotLongRes.isCloudPlaceholder, false);

    // Empty/whitespace path rejects cleanly, and removed render_pdf_page rejects as Unknown action.
    await assert.rejects(
      () => worker.send('is_cloud_placeholder', { path: '' }, 5000),
      /No path provided for is_cloud_placeholder/
    );
    await assert.rejects(
      () => worker.send('is_cloud_placeholder', { path: '   ' }, 5000),
      /No path provided for is_cloud_placeholder/
    );
    await assert.rejects(
      () => worker.send('render_pdf_page', { path: normalFile, pageIndex: 0, maxDim: 160 }, 5000),
      /Unknown action/
    );

    const renamed = path.join(tmpDir, 'normal-renamed.txt');
    fs.renameSync(normalFile, renamed);
    fs.unlinkSync(renamed);
  } finally {
    worker.dispose();
    fs.rmSync(`\\\\?\\${tmpDir}`, { recursive: true, force: true });
  }
});

test('make_image_thumb and copy_file handle [bracket] wildcard-sensitive filenames literally on Windows', { skip: SKIP_PS_SPAWN }, async () => {
  const worker = new WinShellWorker();
  const tmpDir = fs.realpathSync.native(makeTempDir('win-explorer-bracket-'));
  try {
    const bracketPng = path.join(tmpDir, 'shot [1].png');
    const decoyPng = path.join(tmpDir, 'shot 1.png');
    fs.writeFileSync(bracketPng, ONE_PX_PNG);
    // Decoy file with invalid PNG bytes proves [1] is never expanded as a PowerShell wildcard matching "shot 1.png".
    fs.writeFileSync(decoyPng, Buffer.from('not-a-valid-png', 'utf8'));

    const thumbRes = await worker.send('make_image_thumb', { path: bracketPng, maxDim: 128 });
    assert.equal(thumbRes.ok, true);
    assert.ok(thumbRes.dataUrl.startsWith('data:image/'));
    assert.equal(thumbRes.origWidth, 1);
    assert.equal(thumbRes.origHeight, 1);

    const copyRes = await worker.send('copy_file', { paths: [bracketPng] });
    assert.equal(copyRes.ok, true);
    assert.equal(copyRes.count, 1);
    assert.equal(copyRes.skipped, 0);
    assert.equal(copyRes.paths.length, 1);
    assert.equal(copyRes.paths[0].toLowerCase(), bracketPng.toLowerCase());

    const clipRes = await worker.send('get_clipboard_files', { imageDir: '' });
    assert.equal(clipRes.ok, true);
    assert.equal(clipRes.kind, 'files');
    assert.equal(clipRes.paths.length, 1);
    assert.equal(clipRes.paths[0].toLowerCase(), bracketPng.toLowerCase());
  } finally {
    try {
      await worker.send('copy_text', { text: '' }, 3000);
    } catch {
      // Ignore cleanup clipboard error.
    }
    worker.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('get_clipboard_files enforces CF_HDROP 100-item cap and case-insensitive dedup without mutating system clipboard', { skip: SKIP_PS_SPAWN }, async () => {
  const ps1Path = path.join(PLUGIN_ROOT, 'server', 'win-shell-helper.ps1');
  const ps1 = fs.readFileSync(ps1Path, 'utf8');
  const readyMarker = "Write-JsonResponse @{ ready = $true; pid = $PID; mode = $(if ($ThumbWorker) { 'thumb' } else { 'shell' }) }";
  assert.equal(ps1.includes(readyMarker), true, 'win-shell-helper.ps1 must contain ready marker');
  assert.equal(
    ps1.includes('$snapshot = Read-ClipboardSnapshot $imageDir $preferText'),
    true,
    'get_clipboard_files must call Read-ClipboardSnapshot'
  );

  // Override only Read-ClipboardSnapshot in a temp copy so the real get_clipboard_files loop runs without touching the OS clipboard.
  const stubOverride = [
    'function Read-ClipboardSnapshot([string]$imageDir, [bool]$preferText = $false) {',
    '    $arr = [System.IO.File]::ReadAllLines($imageDir, [System.Text.Encoding]::UTF8)',
    '    return @{ kind = "files"; paths = $arr }',
    '}',
    '',
  ].join('\n');

  const tmpDir = makeTempDir('win-explorer-hdrop-cap-');
  const stubScript = path.join(tmpDir, 'win-shell-helper-stub.ps1');
  fs.writeFileSync(stubScript, ps1.replace(readyMarker, `${stubOverride}${readyMarker}`), 'utf8');

  const worker = new WinShellWorker(stubScript);
  const runCase = async (name, inputPaths) => {
    const fixtureFile = path.join(tmpDir, `${name}.txt`);
    fs.writeFileSync(fixtureFile, inputPaths.join('\n'), 'utf8');
    return worker.send('get_clipboard_files', { imageDir: fixtureFile });
  };

  try {
    const makeUnique = (n) =>
      Array.from({ length: n }, (_, i) => `C:\\DropCapTest\\File_${String(i).padStart(3, '0')}.txt`);

    // 1) 105 unique paths + case-differing duplicates + blank/relative entries => deduped and capped at 100 with truncated=true.
    const unique105 = makeUnique(105);
    const mixed105 = [
      '',
      '   ',
      'relative\\ignored.txt',
      ...unique105.slice(0, 5),
      ...unique105.slice(0, 5).map((p) => p.toLowerCase()),
      ...unique105.slice(5),
    ];
    const capRes = await runCase('cap-105', mixed105);
    assert.equal(capRes.ok, true);
    assert.equal(capRes.kind, 'files');
    assert.equal(capRes.paths.length, 100);
    assert.equal(capRes.truncated, true);
    assert.equal(new Set(capRes.paths.map((p) => p.toLowerCase())).size, 100);
    assert.deepEqual(
      capRes.paths.map((p) => p.toLowerCase()),
      unique105.slice(0, 100).map((p) => p.toLowerCase())
    );

    // 2) Exactly 100 unique paths + 10 case-differing duplicates (110 raw) => 100 paths with truncated=false.
    const unique100 = makeUnique(100);
    const dedup100 = [...unique100, ...unique100.slice(0, 10).map((p) => p.toUpperCase())];
    const exactRes = await runCase('exact-100', dedup100);
    assert.equal(exactRes.ok, true);
    assert.equal(exactRes.kind, 'files');
    assert.equal(exactRes.paths.length, 100);
    assert.equal(exactRes.truncated, false);

    // 3) 101 unique paths (exact cap + 1 boundary) => 100 paths with truncated=true.
    const boundaryRes = await runCase('boundary-101', makeUnique(101));
    assert.equal(boundaryRes.ok, true);
    assert.equal(boundaryRes.kind, 'files');
    assert.equal(boundaryRes.paths.length, 100);
    assert.equal(boundaryRes.truncated, true);
  } finally {
    worker.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WinExplorerNative covers OneDrive placeholder bitmask, FileShare.Delete, ToShellPath 8.3 fallback, and SHA-256 clipboard dedup', { skip: SKIP_PS_SPAWN }, () => {
  const ps1 = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'win-shell-helper.ps1'), 'utf8');
  const codeMatch = ps1.match(/\$code = @'\r?\n([\s\S]*?)\r?\n'@/);
  const hashFnMatch = ps1.match(/function Get-ClipboardPngHash12\([\s\S]*?\n\}/);
  const saveFnMatch = ps1.match(/function Save-ClipboardPngBytes\([\s\S]*?\n\}/);
  assert.ok(codeMatch && hashFnMatch && saveFnMatch, 'helper C# and clipboard dedup functions must exist');

  const tmpDir = fs.realpathSync.native(makeTempDir('win-explorer-native-wp2a-'));
  const shareTarget = path.join(tmpDir, 'share-delete.txt');
  const shareRenamed = path.join(tmpDir, 'share-delete-renamed.txt');
  fs.writeFileSync(shareTarget, 'hello-share-delete', 'utf8');

  const seg = 'shortseg_'.repeat(10);
  const deepDir = path.join(tmpDir, seg, seg, seg);
  fs.mkdirSync(`\\\\?\\${deepDir}`, { recursive: true });
  const longFile = path.join(deepDir, 'long-doc.txt');
  fs.writeFileSync(`\\\\?\\${longFile}`, 'long-content', 'utf8');
  assert.ok(longFile.length >= 260);
  const missingLongFile = path.join(deepDir, 'does-not-exist-long-doc.txt');
  assert.ok(missingLongFile.length >= 260);

  const clipDir = path.join(tmpDir, 'clip-dedup');
  const expectedHash12 = crypto.createHash('sha256').update(ONE_PX_PNG).digest('hex').slice(0, 12);
  const pngB64 = ONE_PX_PNG.toString('base64');
  const altPng = makeSolid1BitPng(2, 2);
  const altHash12 = crypto.createHash('sha256').update(altPng).digest('hex').slice(0, 12);
  const altPngB64 = altPng.toString('base64');

  // Also verify pickLocalFiles inline PowerShell script parses cleanly with 0 AST errors.
  let pickerScript = '';
  pickLocalFiles({
    spawnImpl: (_cmd, args) => {
      const idx = args.indexOf('-EncodedCommand');
      pickerScript = Buffer.from(args[idx + 1], 'base64').toString('utf16le');
      const child = {
        stdout: { on() {} },
        stderr: { on() {} },
        on() {},
        killed: false,
        kill() {
          this.killed = true;
        },
      };
      return child;
    },
    timeoutMs: 50,
  }).catch(() => {});

  try {
    const probeScript = [
      "$ErrorActionPreference = 'Stop'",
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      `$code = @'\n${codeMatch[1]}\n'@`,
      'Add-Type -TypeDefinition $code -Language CSharp -ReferencedAssemblies System.Drawing',
      hashFnMatch[0],
      saveFnMatch[0],
      '$errModeOk = [WinExplorerNative]::SuppressCriticalErrorDialogs()',
      // 1) OneDrive placeholder attribute matrix.
      '$attrResults = @{',
      '  invalid = [WinExplorerNative]::IsCloudPlaceholderAttributes([WinExplorerNative]::INVALID_FILE_ATTRIBUTES)',
      '  normal = [WinExplorerNative]::IsCloudPlaceholderAttributes([uint32]0x20)',
      '  offlineOnly = [WinExplorerNative]::IsCloudPlaceholderAttributes([WinExplorerNative]::FILE_ATTRIBUTE_OFFLINE)',
      '  reparseOnly = [WinExplorerNative]::IsCloudPlaceholderAttributes([WinExplorerNative]::FILE_ATTRIBUTE_REPARSE_POINT)',
      '  offlineAndReparse = [WinExplorerNative]::IsCloudPlaceholderAttributes([WinExplorerNative]::FILE_ATTRIBUTE_OFFLINE -bor [WinExplorerNative]::FILE_ATTRIBUTE_REPARSE_POINT)',
      '  recallOnOpen = [WinExplorerNative]::IsCloudPlaceholderAttributes([WinExplorerNative]::FILE_ATTRIBUTE_RECALL_ON_OPEN)',
      '  recallOnDataAccess = [WinExplorerNative]::IsCloudPlaceholderAttributes([WinExplorerNative]::FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)',
      '}',
      // 2) FileShare.Delete allows atomic rename while OpenFileRead holds the stream open.
      '$openStream = [WinExplorerNative]::OpenFileRead($env:SHARE_TARGET)',
      'try {',
      '  [System.IO.File]::Move($env:SHARE_TARGET, $env:SHARE_RENAMED)',
      '  $renameWhileOpenOk = [System.IO.File]::Exists($env:SHARE_RENAMED)',
      '} finally {',
      '  $openStream.Dispose()',
      '}',
      // 3) ToShellPath >=260 existing path, non-existent >=260 fallback, device-only untouched, short path unchanged.
      '$shellLong = [WinExplorerNative]::ToShellPath("\\\\?\\" + $env:LONG_FILE)',
      '$shellLongExists = [WinExplorerNative]::FileExists($shellLong)',
      '$shellMissingLong = [WinExplorerNative]::ToShellPath("\\\\?\\" + $env:MISSING_LONG_FILE)',
      '$shellVolume = [WinExplorerNative]::ToShellPath("\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\demo.txt")',
      '$shellNormal = [WinExplorerNative]::ToShellPath($env:SHARE_RENAMED)',
      // 4) Clipboard PNG SHA-256 dedup & mtime refresh while open for reading.
      `$pngBytes = [Convert]::FromBase64String('${pngB64}')`,
      `$altBytes = [Convert]::FromBase64String('${altPngB64}')`,
      '$clip1 = Save-ClipboardPngBytes $env:CLIP_DIR $pngBytes',
      '$oldUtc = [DateTime]::SpecifyKind([DateTime]::Parse("2020-01-01T00:00:00Z"), [DateTimeKind]::Utc)',
      '[System.IO.File]::SetLastWriteTimeUtc($clip1, $oldUtc)',
      '$reader = [WinExplorerNative]::OpenFileRead($clip1)',
      'try {',
      '  $clip2 = Save-ClipboardPngBytes $env:CLIP_DIR $pngBytes',
      '} finally {',
      '  $reader.Dispose()',
      '}',
      '$mtimeAfter = [System.IO.File]::GetLastWriteTimeUtc($clip2).Year',
      '$clipAlt = Save-ClipboardPngBytes $env:CLIP_DIR $altBytes',
      '$clipFiles = @([System.IO.Directory]::GetFiles($env:CLIP_DIR) | ForEach-Object { [System.IO.Path]::GetFileName($_) })',
      // 5) Parse pickLocalFiles inline script AST.
      '$parseErrors = $null; $parseTokens = $null',
      '[void][System.Management.Automation.Language.Parser]::ParseInput($env:PICKER_SCRIPT, [ref]$parseTokens, [ref]$parseErrors)',
      '@{',
      '  errModeOk = $errModeOk',
      '  attrResults = $attrResults',
      '  renameWhileOpenOk = $renameWhileOpenOk',
      '  shellLong = $shellLong',
      '  shellLongExists = $shellLongExists',
      '  shellMissingLong = $shellMissingLong',
      '  shellVolume = $shellVolume',
      '  shellNormal = $shellNormal',
      '  clip1 = $clip1',
      '  clip2 = $clip2',
      '  clipAlt = $clipAlt',
      '  mtimeAfter = $mtimeAfter',
      '  clipFiles = $clipFiles',
      '  pickerAstErrorCount = $parseErrors.Count',
      '} | ConvertTo-Json -Compress -Depth 5',
    ].join('\n');

    const probeFile = path.join(tmpDir, 'wp2a-probe.ps1');
    fs.writeFileSync(probeFile, probeScript, 'utf8');
    const res = spawnSync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', probeFile],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 20000,
        env: {
          ...process.env,
          SHARE_TARGET: shareTarget,
          SHARE_RENAMED: shareRenamed,
          LONG_FILE: longFile,
          MISSING_LONG_FILE: missingLongFile,
          CLIP_DIR: clipDir,
          PICKER_SCRIPT: pickerScript,
        },
      }
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const parsed = JSON.parse(res.stdout.trim());

    assert.equal(parsed.errModeOk, true);
    assert.deepEqual(parsed.attrResults, {
      invalid: false,
      normal: false,
      offlineOnly: false,
      reparseOnly: false,
      offlineAndReparse: true,
      recallOnOpen: true,
      recallOnDataAccess: true,
    });
    assert.equal(parsed.renameWhileOpenOk, true, 'OpenFileRead must include FileShare.Delete so rename succeeds while open');

    assert.equal(parsed.shellLongExists, true);
    const resolvedShellLong = fs.realpathSync
      .native(parsed.shellLong.length >= 260 ? `\\\\?\\${parsed.shellLong}` : parsed.shellLong)
      .replace(/^\\\\\?\\/, '');
    assert.equal(resolvedShellLong.toLowerCase(), longFile.toLowerCase());
    assert.equal(parsed.shellMissingLong.toLowerCase(), missingLongFile.toLowerCase());
    assert.equal(parsed.shellVolume, '\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\demo.txt');
    assert.equal(parsed.shellNormal.toLowerCase(), shareRenamed.toLowerCase());

    assert.equal(path.basename(parsed.clip1), `clipboard-${expectedHash12}.png`);
    assert.equal(parsed.clip2, parsed.clip1, 'duplicate screenshot must reuse identical SHA-256 path');
    assert.ok(parsed.mtimeAfter >= 2025, `duplicate reuse must refresh mtime, got year ${parsed.mtimeAfter}`);
    assert.equal(path.basename(parsed.clipAlt), `clipboard-${altHash12}.png`);
    assert.notEqual(parsed.clipAlt, parsed.clip1);
    assert.equal(parsed.clipFiles.length, 2, 'only two distinct SHA-256 PNGs should exist on disk');
    assert.equal(parsed.pickerAstErrorCount, 0, 'pickLocalFiles inline PS script must parse with 0 AST errors');
  } finally {
    fs.rmSync(`\\\\?\\${tmpDir}`, { recursive: true, force: true });
  }
});

test('win-shell-helper.ps1 self-terminates when WIN_EXPLORER_PARENT_PID exits even with stdin still open', { skip: SKIP_PS_SPAWN }, async () => {
  const helperPath = path.join(PLUGIN_ROOT, 'server', 'win-shell-helper.ps1');
  const dummyParent = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  let helper = null;
  try {
    assert.ok(Number.isInteger(dummyParent.pid) && dummyParent.pid > 0);
    helper = spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', helperPath],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, WIN_EXPLORER_PARENT_PID: String(dummyParent.pid) },
      }
    );

    // Wait for helper ready signal.
    await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('helper did not emit ready')), 15000);
      helper.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line.trim());
            if (msg.ready) {
              clearTimeout(timer);
              resolve();
              return;
            }
          } catch {
            // Ignore non-JSON lines.
          }
        }
      });
      helper.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`helper exited early with code ${code}`));
      });
    });

    // Kill dummy parent while keeping helper.stdin open -> watchdog must terminate helper promptly.
    const exitPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('watchdog did not terminate orphan helper in time')), 8000);
      helper.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    dummyParent.kill();
    const exitCode = await exitPromise;
    assert.equal(exitCode, 0, 'parent watchdog should terminate orphan helper cleanly with exit code 0');
  } finally {
    if (!dummyParent.killed) {
      try { dummyParent.kill(); } catch {}
    }
    if (helper && !helper.killed) {
      try { helper.kill(); } catch {}
    }
  }
});

async function disposeWorkerAndWaitExit(worker) {
  const proc = worker.proc;
  const exited =
    proc && proc.exitCode === null && proc.signalCode === null
      ? new Promise((resolve) => {
          const timer = setTimeout(resolve, 3000);
          proc.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        })
      : Promise.resolve();
  worker.dispose();
  await exited;
}

test('win-shell-helper.ps1 precompiles and reuses hashed WinExplorerNative DLL cache, cleans stale entries post-ready, and recovers from corrupt DLL', { skip: SKIP_PS_SPAWN }, async () => {
  const tmpDir = fs.realpathSync.native(makeTempDir('win-explorer-dll-cache-'));
  const cacheDir = path.join(tmpDir, 'cache');
  const workers = [];

  try {
    // 1) Cold start compiles WinExplorerNative-<hash>.dll into cacheDir.
    const w1 = new WinShellWorker(undefined, { cacheDir });
    workers.push(w1);
    const ping1 = await w1.send('ping', {}, 20000);
    assert.equal(ping1.ok, true);
    assert.equal(ping1.compiled, true);
    await disposeWorkerAndWaitExit(w1);

    const filesAfterCold = fs.readdirSync(cacheDir);
    const dllFiles = filesAfterCold.filter((f) => /^WinExplorerNative-[0-9a-f]{16}\.dll$/.test(f));
    assert.equal(dllFiles.length, 1, `expected 1 hashed DLL in cacheDir, got: ${filesAfterCold.join(', ')}`);
    assert.equal(
      filesAfterCold.some((f) => f.endsWith('.tmp.dll')),
      false,
      'no leftover .tmp.dll should remain after cold compile'
    );
    const activeDllPath = path.join(cacheDir, dllFiles[0]);
    const dllBytes = fs.readFileSync(activeDllPath);
    assert.ok(dllBytes.length > 1024, `cached DLL unexpectedly small: ${dllBytes.length}`);
    assert.equal(dllBytes[0], 0x4d, 'cached DLL must start with PE MZ header');
    assert.equal(dllBytes[1], 0x5a, 'cached DLL must start with PE MZ header');

    // Seed stale (>24h) & recent (<24h) old DLLs and stale (>1h) & fresh (<1h) .tmp.dll files.
    const nowSec = Date.now() / 1000;
    const staleDll = path.join(cacheDir, 'WinExplorerNative-0000000000000000.dll');
    const recentDll = path.join(cacheDir, 'WinExplorerNative-1111111111111111.dll');
    const staleTmp = path.join(cacheDir, 'WinExplorerNative-deadbeef00000000.9999.abcd1234.tmp.dll');
    const freshTmp = path.join(cacheDir, 'WinExplorerNative-deadbeef00000000.9999.efgh5678.tmp.dll');
    fs.writeFileSync(staleDll, 'old-dll', 'utf8');
    fs.utimesSync(staleDll, nowSec - 48 * 3600, nowSec - 48 * 3600);
    fs.writeFileSync(recentDll, 'recent-dll', 'utf8');
    fs.utimesSync(recentDll, nowSec - 3600, nowSec - 3600);
    fs.writeFileSync(staleTmp, 'old-tmp', 'utf8');
    fs.utimesSync(staleTmp, nowSec - 2 * 3600, nowSec - 2 * 3600);
    fs.writeFileSync(freshTmp, 'fresh-tmp', 'utf8');
    fs.utimesSync(freshTmp, nowSec - 60, nowSec - 60);

    // 2) Second start loads precompiled DLL from cacheDir and prunes stale files after ready.
    const w2 = new WinShellWorker(undefined, { cacheDir });
    workers.push(w2);
    const ping2 = await w2.send('ping', {}, 20000);
    assert.equal(ping2.ok, true);
    assert.equal(ping2.compiled, true);
    await disposeWorkerAndWaitExit(w2);

    assert.equal(fs.existsSync(activeDllPath), true, 'active cached DLL must remain intact');
    assert.equal(fs.existsSync(staleDll), false, 'stale >24h old DLL must be cleaned up post-ready');
    assert.equal(fs.existsSync(recentDll), true, 'recent <24h old DLL must be preserved');
    assert.equal(fs.existsSync(staleTmp), false, 'stale >1h .tmp.dll must be cleaned up post-ready');
    assert.equal(fs.existsSync(freshTmp), true, 'fresh <1h .tmp.dll must be preserved');

    // 3) Corrupted cached DLL triggers automatic fallback/self-heal without breaking startup.
    fs.writeFileSync(activeDllPath, Buffer.from('corrupted-not-a-valid-dll', 'utf8'));
    const w3 = new WinShellWorker(undefined, { cacheDir });
    workers.push(w3);
    const ping3 = await w3.send('ping', {}, 20000);
    assert.equal(ping3.ok, true);
    assert.equal(ping3.compiled, true);
    await disposeWorkerAndWaitExit(w3);

    const healedBytes = fs.readFileSync(activeDllPath);
    assert.ok(healedBytes.length > 1024, 'corrupted cached DLL should be self-healed on recompile');
    assert.equal(healedBytes[0], 0x4d);
    assert.equal(healedBytes[1], 0x5a);
  } finally {
    for (const w of workers) {
      await disposeWorkerAndWaitExit(w);
    }
    for (let i = 0; i < 15; i += 1) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  }
});

test('recycle_items batches multiple files in a single IFileOperation with pre-validation, skipped counts, and accurate partial-failure reporting', { skip: SKIP_PS_SPAWN }, async () => {
  const tmpDir = fs.realpathSync.native(makeTempDir('win-explorer-batch-recycle-'));
  const cacheDir = path.join(tmpDir, 'cache');
  const worker = new WinShellWorker(undefined, { cacheDir });
  let locker = null;

  try {
    // 1) Illegal path in a mixed batch rejects the entire batch before deleting any valid file.
    const keep1 = path.join(tmpDir, 'keep-1.txt');
    const keep2 = path.join(tmpDir, 'keep-2.txt');
    fs.writeFileSync(keep1, 'keep1', 'utf8');
    fs.writeFileSync(keep2, 'keep2', 'utf8');
    await assert.rejects(
      () => worker.send('recycle_items', { paths: [keep1, 'C:\\', keep2] }),
      /Refusing to recycle root/
    );
    await assert.rejects(
      () => worker.send('recycle_items', { paths: [keep1, '\\\\localhost\\share\\nope.txt', keep2] }),
      /Refusing to recycle network/
    );
    assert.equal(fs.existsSync(keep1), true, 'valid file before illegal path must not be deleted');
    assert.equal(fs.existsSync(keep2), true, 'valid file after illegal path must not be deleted');

    // 2) Normal 3-file batch recycle with a missing path (and duplicate) moves all 3 in one call.
    const b1 = path.join(tmpDir, 'batch-1.txt');
    const b2 = path.join(tmpDir, 'batch-2.txt');
    const b3 = path.join(tmpDir, 'batch-3.txt');
    const missing = path.join(tmpDir, 'missing-4.txt');
    fs.writeFileSync(b1, 'b1', 'utf8');
    fs.writeFileSync(b2, 'b2', 'utf8');
    fs.writeFileSync(b3, 'b3', 'utf8');

    const batchRes = await worker.send('recycle_items', { paths: [b1, missing, b2, b3, b1] }, 20000);
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.count, 3);
    assert.equal(batchRes.skipped, 2);
    assert.deepEqual(
      batchRes.paths.map((p) => p.toLowerCase()),
      [b1.toLowerCase(), b2.toLowerCase(), b3.toLowerCase()]
    );
    assert.equal(fs.existsSync(b1), false);
    assert.equal(fs.existsSync(b2), false);
    assert.equal(fs.existsSync(b3), false);

    // All-missing batch succeeds cleanly without invoking IFileOperation.
    const allMissingRes = await worker.send('recycle_items', {
      paths: [missing, path.join(tmpDir, 'missing-5.txt')],
    });
    assert.equal(allMissingRes.ok, true);
    assert.equal(allMissingRes.count, 0);
    assert.deepEqual(allMissingRes.paths, []);
    assert.equal(allMissingRes.skipped, 2);

    // 3) 3-file batch with 2nd file locked reports exact already-moved count and failedPath.
    const p1 = path.join(tmpDir, 'partial-1.txt');
    const p2Locked = path.join(tmpDir, 'partial-2-locked.txt');
    const p3 = path.join(tmpDir, 'partial-3.txt');
    fs.writeFileSync(p1, 'p1', 'utf8');
    fs.writeFileSync(p2Locked, 'p2-locked', 'utf8');
    fs.writeFileSync(p3, 'p3', 'utf8');

    locker = spawn(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$fs = [System.IO.File]::Open($env:LOCK_TARGET, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); Write-Output READY; Start-Sleep -Seconds 30; $fs.Close()',
      ],
      { env: { ...process.env, LOCK_TARGET: p2Locked }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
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

    let partialErr = null;
    try {
      await worker.send('recycle_items', { paths: [p1, p2Locked, p3] }, 15000);
    } catch (err) {
      partialErr = err;
    }
    assert.ok(partialErr instanceof Error, 'batch containing a locked file must reject');
    assert.match(partialErr.message, /Failed to move to Recycle Bin/);
    assert.equal(fs.existsSync(p2Locked), true, 'locked 2nd file must remain intact');
    assert.equal(
      partialErr.message.toLowerCase().includes(p2Locked.toLowerCase()),
      true,
      `error message must identify locked failedPath (${p2Locked}), got: ${partialErr.message}`
    );
    const movedActual = [p1, p2Locked, p3].filter((p) => !fs.existsSync(p)).length;
    if (movedActual > 0) {
      assert.equal(
        partialErr.message.includes(`already moved ${movedActual},`),
        true,
        `expected exact already moved count ${movedActual} in: ${partialErr.message}`
      );
      assert.equal(fs.existsSync(p3), true, 'FOFX_EARLYFAILURE should stop before deleting 3rd file');
    } else {
      assert.equal(partialErr.message.includes('already moved'), false);
    }

    // Worker stays healthy immediately after partial batch failure.
    const pingAfter = await worker.send('ping');
    assert.equal(pingAfter.ok, true);
  } finally {
    if (locker && !locker.killed) {
      try { locker.kill(); } catch {}
    }
    await disposeWorkerAndWaitExit(worker);
    for (let i = 0; i < 15; i += 1) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  }
});

function injectExifOrientation(jpegBuf, orientation) {
  assert.ok(jpegBuf.length > 2 && jpegBuf[0] === 0xff && jpegBuf[1] === 0xd8, 'input must be a valid JPEG');
  // Standard APP1 Exif segment with single little-endian IFD0 tag 0x0112 (Orientation, SHORT, count=1).
  const app1 = Buffer.from([
    0xff, 0xe1,
    0x00, 0x22, // segment length = 34 bytes
    0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
    0x49, 0x49, // "II" little-endian TIFF header
    0x2a, 0x00, // TIFF magic 42
    0x08, 0x00, 0x00, 0x00, // IFD0 offset = 8
    0x01, 0x00, // 1 directory entry
    0x12, 0x01, // Tag 0x0112 (Orientation)
    0x03, 0x00, // Type 3 (SHORT)
    0x01, 0x00, 0x00, 0x00, // Count = 1
    orientation & 0xff, (orientation >> 8) & 0xff, 0x00, 0x00, // Orientation value
    0x00, 0x00, 0x00, 0x00, // Next IFD offset = 0
  ]);
  return Buffer.concat([jpegBuf.subarray(0, 2), app1, jpegBuf.subarray(2)]);
}

test('make_image_thumb applies EXIF Orientation=6 (90 CW) before computing dimensions and scaling', { skip: SKIP_PS_SPAWN }, async () => {
  const tmpDir = fs.realpathSync.native(makeTempDir('win-explorer-exif-'));
  const plainJpg = path.join(tmpDir, 'plain-120x60.jpg');
  const exifJpg = path.join(tmpDir, 'exif-orient6-120x60.jpg');
  const worker = new WinShellWorker();

  try {
    const genRes = spawnSync(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Add-Type -AssemblyName System.Drawing; $bmp = New-Object System.Drawing.Bitmap(120, 60); try { $g = [System.Drawing.Graphics]::FromImage($bmp); try { $g.Clear([System.Drawing.Color]::CornflowerBlue) } finally { $g.Dispose() }; $bmp.Save($env:OUT_JPG, [System.Drawing.Imaging.ImageFormat]::Jpeg) } finally { $bmp.Dispose() }',
      ],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000,
        env: { ...process.env, OUT_JPG: plainJpg },
      }
    );
    assert.equal(genRes.status, 0, genRes.stderr || genRes.stdout);

    const rawJpeg = fs.readFileSync(plainJpg);
    fs.writeFileSync(exifJpg, injectExifOrientation(rawJpeg, 6));

    const plainThumb = await worker.send('make_image_thumb', { path: plainJpg, maxDim: 200 });
    assert.equal(plainThumb.ok, true);
    assert.equal(plainThumb.origWidth, 120);
    assert.equal(plainThumb.origHeight, 60);
    assert.equal(plainThumb.width, 120);
    assert.equal(plainThumb.height, 60);

    const rotatedThumb = await worker.send('make_image_thumb', { path: exifJpg, maxDim: 200 });
    assert.equal(rotatedThumb.ok, true);
    assert.ok(rotatedThumb.dataUrl.startsWith('data:image/jpeg;base64,'));
    assert.equal(rotatedThumb.origWidth, 60, 'EXIF Orientation=6 must rotate 120x60 into 60x120');
    assert.equal(rotatedThumb.origHeight, 120, 'EXIF Orientation=6 must rotate 120x60 into 60x120');
    assert.equal(rotatedThumb.width, 60);
    assert.equal(rotatedThumb.height, 120);

    const scaledRotated = await worker.send('make_image_thumb', { path: exifJpg, maxDim: 60 });
    assert.equal(scaledRotated.ok, true);
    assert.equal(scaledRotated.origWidth, 60);
    assert.equal(scaledRotated.origHeight, 120);
    assert.equal(scaledRotated.width, 30);
    assert.equal(scaledRotated.height, 60);
  } finally {
    await disposeWorkerAndWaitExit(worker);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('win-shell-helper.ps1 handles concurrent cold DLL compilation race and falls back to in-memory Add-Type when cacheDir is unwritable', { skip: SKIP_PS_SPAWN }, async () => {
  const tmpDir = fs.realpathSync.native(makeTempDir('win-explorer-dll-race-'));
  const sharedCacheDir = path.join(tmpDir, 'shared-cache');
  const fileBlockerPath = path.join(tmpDir, 'blocked-cache-file');
  fs.writeFileSync(fileBlockerPath, 'not-a-directory', 'utf8');
  const workers = [];

  try {
    // 1) Two independent workers race on the same empty cacheDir simultaneously.
    const wA = new WinShellWorker(undefined, { cacheDir: sharedCacheDir });
    const wB = new WinShellWorker(undefined, { cacheDir: sharedCacheDir });
    workers.push(wA, wB);
    const [pingA, pingB] = await Promise.all([
      wA.send('ping', {}, 25000),
      wB.send('ping', {}, 25000),
    ]);
    assert.equal(pingA.ok, true);
    assert.equal(pingA.compiled, true);
    assert.equal(pingB.ok, true);
    assert.equal(pingB.compiled, true);

    await Promise.all([disposeWorkerAndWaitExit(wA), disposeWorkerAndWaitExit(wB)]);

    const entries = fs.readdirSync(sharedCacheDir);
    const dllFiles = entries.filter((f) => /^WinExplorerNative-[0-9a-f]{16}\.dll$/.test(f));
    assert.equal(dllFiles.length, 1, `concurrent cold compile must converge to 1 shared DLL, got: ${entries.join(', ')}`);
    assert.equal(
      entries.some((f) => f.endsWith('.tmp.dll')),
      false,
      `no leftover .tmp.dll should remain after concurrent cold compile, got: ${entries.join(', ')}`
    );

    // 2) cacheDir pointing to an existing regular file (uncreatable directory) falls back cleanly to in-memory Add-Type.
    const wFallback = new WinShellWorker(undefined, { cacheDir: fileBlockerPath });
    workers.push(wFallback);
    const fallbackPing = await wFallback.send('ping', {}, 25000);
    assert.equal(fallbackPing.ok, true);
    assert.equal(fallbackPing.compiled, true);
    await disposeWorkerAndWaitExit(wFallback);
    assert.equal(fs.statSync(fileBlockerPath).isFile(), true);
    assert.equal(fs.readFileSync(fileBlockerPath, 'utf8'), 'not-a-directory');
  } finally {
    for (const w of workers) {
      await disposeWorkerAndWaitExit(w);
    }
    for (let i = 0; i < 15; i += 1) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  }
});

test('Batch 3C win-shell-helper: transfer_items (copy/collision/move/self-nest guard), create_zip, and cut CF_HDROP DropEffect', { skip: SKIP_PS_SPAWN }, async () => {
  const tmpDir = fs.realpathSync.native(makeTempDir('win-explorer-batch3c-'));
  const srcDir = path.join(tmpDir, 'src');
  const destDir = path.join(tmpDir, 'dest');
  const nestedSub = path.join(srcDir, 'sub');
  fs.mkdirSync(nestedSub, { recursive: true });
  fs.mkdirSync(destDir, { recursive: true });
  const file1 = path.join(srcDir, 'hello.txt');
  const file2 = path.join(nestedSub, 'inner.txt');
  fs.writeFileSync(file1, 'hello-3c', 'utf8');
  fs.writeFileSync(file2, 'inner-3c', 'utf8');

  const worker = new WinShellWorker();
  try {
    // 1) transfer_items copy -> creates copy in destDir, then second copy auto-renames on collision.
    const copy1 = await worker.send('transfer_items', { paths: [file1], destDir, mode: 'copy', renameOnCollision: true }, 20000);
    assert.equal(copy1.ok, true);
    assert.equal(copy1.mode, 'copy');
    assert.equal(fs.existsSync(path.join(destDir, 'hello.txt')), true);

    const copy2 = await worker.send('transfer_items', { paths: [file1], destDir, mode: 'copy', renameOnCollision: true }, 20000);
    assert.equal(copy2.ok, true);
    const destEntriesAfterCopy2 = fs.readdirSync(destDir);
    assert.equal(destEntriesAfterCopy2.length, 2, 'collision copy must auto-rename instead of overwriting');

    // 2) Self-nesting folder copy guard (copying srcDir into srcDir/sub must fail cleanly).
    await assert.rejects(
      () => worker.send('transfer_items', { paths: [srcDir], destDir: nestedSub, mode: 'copy' }, 20000),
      /into itself/i
    );

    // 3) create_zip archives mixed file + folder atomically into a valid ZIP.
    const zipPath = path.join(tmpDir, 'bundle.zip');
    const zipRes = await worker.send('create_zip', { paths: [file1, nestedSub], destZip: zipPath }, 20000);
    assert.equal(zipRes.ok, true);
    assert.equal(fs.existsSync(zipPath), true);
    assert.equal(zipRes.entryCount, 2);
    assert.ok(zipRes.bytes > 22);
    const zipBuf = fs.readFileSync(zipPath);
    assert.equal(zipBuf[0], 0x50);
    assert.equal(zipBuf[1], 0x4b);

    // 4) transfer_items move removes source and places file in destDir.
    const moveTarget = path.join(tmpDir, 'move-me.txt');
    fs.writeFileSync(moveTarget, 'move-body', 'utf8');
    const moveRes = await worker.send('transfer_items', { paths: [moveTarget], destDir, mode: 'move' }, 20000);
    assert.equal(moveRes.ok, true);
    assert.equal(moveRes.mode, 'move');
    assert.equal(fs.existsSync(moveTarget), false);
    assert.equal(fs.readFileSync(path.join(destDir, 'move-me.txt'), 'utf8'), 'move-body');

    // 5) copy_file with cut=true writes DROPEFFECT_MOVE and get_clipboard_files reads dropEffect='move'.
    const cutRes = await worker.send('copy_file', { paths: [zipPath], cut: true }, 15000);
    assert.equal(cutRes.ok, true);
    assert.equal(cutRes.effect, 'move');
    const clipRes = await worker.send('get_clipboard_files', { imageDir: '' }, 15000);
    assert.equal(clipRes.ok, true);
    assert.equal(clipRes.kind, 'files');
    assert.equal(clipRes.dropEffect, 'move');
    assert.equal(clipRes.paths[0].toLowerCase(), zipPath.toLowerCase());
  } finally {
    await disposeWorkerAndWaitExit(worker);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Batch 3 UX tail win-shell-helper: copy_image PNG+DIB+EXIF roundtrip, timestamp pasted image naming, and reveal multi-path guards', { skip: SKIP_PS_SPAWN }, async () => {
  checkPowerShellHelper({ parseAst: true });
  const tmpDir = fs.realpathSync.native(makeTempDir('win-explorer-batch3-tail-'));
  const worker = new WinShellWorker();

  try {
    // 1) copy_image writes PNG + DIB dual format, applies EXIF Orientation=6, and immediately unlocks source file.
    const plainJpg = path.join(tmpDir, 'plain-40x20.jpg');
    const exifJpg = path.join(tmpDir, 'exif6-40x20.jpg');
    const genRes = spawnSync(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Add-Type -AssemblyName System.Drawing; $bmp = New-Object System.Drawing.Bitmap(40, 20); try { $g = [System.Drawing.Graphics]::FromImage($bmp); try { $g.Clear([System.Drawing.Color]::Teal) } finally { $g.Dispose() }; $bmp.Save($env:OUT_JPG, [System.Drawing.Imaging.ImageFormat]::Jpeg) } finally { $bmp.Dispose() }',
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 15000, env: { ...process.env, OUT_JPG: plainJpg } }
    );
    assert.equal(genRes.status, 0, genRes.stderr || genRes.stdout);
    fs.writeFileSync(exifJpg, injectExifOrientation(fs.readFileSync(plainJpg), 6));

    const copyImgRes = await worker.send('copy_image', { path: exifJpg }, 15000);
    assert.equal(copyImgRes.ok, true);
    assert.equal(copyImgRes.action, 'copy_image');
    assert.equal(copyImgRes.width, 20, 'EXIF Orientation=6 must rotate 40x20 to 20x40');
    assert.equal(copyImgRes.height, 40, 'EXIF Orientation=6 must rotate 40x20 to 20x40');
    assert.ok(copyImgRes.bytes > 0);
    assert.deepEqual(copyImgRes.formats, ['PNG', 'DIB']);

    // Source image must be unlocked immediately so it can be renamed/deleted right after copy_image.
    const movedJpg = path.join(tmpDir, 'exif6-moved.jpg');
    fs.renameSync(exifJpg, movedJpg);
    assert.equal(fs.existsSync(movedJpg), true);

    // Inspect live Windows clipboard: both PNG and Bitmap/DIB formats must be present with matching 20x40 dimensions.
    const inspectClip = spawnSync(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-STA',
        '-Command',
        [
          "$ErrorActionPreference = 'Stop'",
          'Add-Type -AssemblyName System.Windows.Forms',
          'Add-Type -AssemblyName System.Drawing',
          '$d = [System.Windows.Forms.Clipboard]::GetDataObject()',
          '$hasPng = $d.GetDataPresent("PNG", $false)',
          '$hasBmp = $d.GetDataPresent([System.Windows.Forms.DataFormats]::Bitmap, $true)',
          '$hasDib = $d.GetDataPresent([System.Windows.Forms.DataFormats]::Dib, $true)',
          '$pngOk = $false; $bmpW = 0; $bmpH = 0',
          'if ($hasPng) { $s = $d.GetData("PNG", $false); try { $b = $s.ToArray(); $pngOk = ($b.Length -ge 8 -and $b[0] -eq 0x89 -and $b[1] -eq 0x50 -and $b[2] -eq 0x4E -and $b[3] -eq 0x47) } finally { if ($s -is [System.IDisposable]) { $s.Dispose() } } }',
          'if ($hasBmp) { $im = $d.GetData([System.Windows.Forms.DataFormats]::Bitmap, $true); try { $bmpW = $im.Width; $bmpH = $im.Height } finally { $im.Dispose() } }',
          '@{ hasPng = $hasPng; hasBmp = $hasBmp; hasDib = $hasDib; pngOk = $pngOk; bmpW = $bmpW; bmpH = $bmpH } | ConvertTo-Json -Compress',
        ].join('\n'),
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 }
    );
    assert.equal(inspectClip.status, 0, inspectClip.stderr || inspectClip.stdout);
    const clipInfo = JSON.parse(inspectClip.stdout.trim());
    assert.equal(clipInfo.hasPng, true, 'clipboard must contain PNG format');
    assert.equal(clipInfo.pngOk, true, 'PNG clipboard payload must have valid PNG magic header');
    assert.equal(clipInfo.hasBmp, true, 'clipboard must contain Bitmap format');
    assert.equal(clipInfo.hasDib, true, 'clipboard must contain DIB format');
    assert.equal(clipInfo.bmpW, 20);
    assert.equal(clipInfo.bmpH, 40);

    // 2) get_clipboard_files with imageNameStyle='timestamp' saves pasted-YYYYMMDD-HHMMSS.png and resolves collisions with -2.
    const pasteDir = path.join(tmpDir, 'paste-dest');
    fs.mkdirSync(pasteDir);
    const saved1 = await worker.send('get_clipboard_files', { imageDir: pasteDir, imageNameStyle: 'timestamp' }, 15000);
    assert.equal(saved1.ok, true);
    assert.equal(saved1.kind, 'image');
    assert.equal(saved1.paths.length, 1);
    const name1 = path.basename(saved1.paths[0]);
    assert.match(name1, /^pasted-\d{8}-\d{6}\.png$/);
    assert.equal(fs.existsSync(saved1.paths[0]), true);

    const saved2 = await worker.send('get_clipboard_files', { imageDir: pasteDir, imageNameStyle: 'timestamp' }, 15000);
    assert.equal(saved2.ok, true);
    assert.equal(saved2.kind, 'image');
    const name2 = path.basename(saved2.paths[0]);
    assert.match(name2, /^pasted-\d{8}-\d{6}(?:-2)?\.png$/);
    assert.notEqual(saved2.paths[0].toLowerCase(), saved1.paths[0].toLowerCase());
    assert.equal(fs.readdirSync(pasteDir).filter((f) => f.endsWith('.tmp')).length, 0, 'no leftover .tmp files');

    // 3) copy_image guards: invalid non-image file and missing file reject cleanly.
    const notImg = path.join(tmpDir, 'plain.txt');
    fs.writeFileSync(notImg, 'not an image', 'utf8');
    await assert.rejects(() => worker.send('copy_image', { path: notImg }), /Unsupported or invalid image file/);
    await assert.rejects(
      () => worker.send('copy_image', { path: path.join(tmpDir, 'missing.png') }),
      /Image file does not exist/
    );

    // 4) reveal multi-path guards reject empty and all-missing lists cleanly without opening Explorer.
    await assert.rejects(() => worker.send('reveal', { paths: [] }), /No paths provided for reveal/);
    await assert.rejects(
      () => worker.send('reveal', { paths: [path.join(tmpDir, 'nope-1.txt'), path.join(tmpDir, 'nope-2.txt')] }),
      /Path does not exist/
    );
  } finally {
    try {
      await worker.send('copy_text', { text: '' }, 3000);
    } catch {
      // Ignore clipboard cleanup error.
    }
    await disposeWorkerAndWaitExit(worker);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Batch 4B: single-line ASCII JSON protocol, FindFirstFileExW list_dir_fast, and MTA -ThumbWorker idle auto-exit', { skip: SKIP_PS_SPAWN }, async () => {
  checkPowerShellHelper({ parseAst: true });
  const tmpDir = fs.realpathSync.native(makeTempDir('win-explorer-batch4b-'));
  const cacheDir = path.join(tmpDir, 'cache');
  const scanDir = path.join(tmpDir, 'scan_目录_🚀');
  fs.mkdirSync(scanDir, { recursive: true });

  // Populate scanDir with regular file, subdir, Unicode/emoji file, dotfile, +H file, +S file, and directory junction.
  const normalFile = path.join(scanDir, 'alpha.txt');
  const unicodePng = path.join(scanDir, '图片_🚀.png');
  const subDir = path.join(scanDir, 'sub_dir');
  const dotFile = path.join(scanDir, '.dot-hidden');
  const attrHiddenFile = path.join(scanDir, 'ntfs-hidden.txt');
  const attrSystemFile = path.join(scanDir, 'ntfs-system.txt');
  const junctionDir = path.join(scanDir, 'sub_junction');
  fs.writeFileSync(normalFile, 'hello-4b-12345', 'utf8');
  fs.writeFileSync(unicodePng, ONE_PX_PNG);
  fs.mkdirSync(subDir);
  fs.writeFileSync(dotFile, 'dot', 'utf8');
  fs.writeFileSync(attrHiddenFile, 'hid', 'utf8');
  fs.writeFileSync(attrSystemFile, 'sys', 'utf8');

  fs.symlinkSync(subDir, junctionDir, 'junction');
  const setAttrRes = spawnSync(
    'powershell.exe',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '[System.IO.File]::SetAttributes($env:HID_PATH, [System.IO.FileAttributes]::Hidden); [System.IO.File]::SetAttributes($env:SYS_PATH, [System.IO.FileAttributes]::System)',
    ],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      env: { ...process.env, HID_PATH: attrHiddenFile, SYS_PATH: attrSystemFile },
    }
  );
  assert.equal(setAttrRes.status, 0, setAttrRes.stderr || setAttrRes.stdout);

  // 1) Raw wire protocol verification: pure single-line ASCII JSON, zero double-Base64 inflation on dataUrl.
  const helperPath = path.join(PLUGIN_ROOT, 'server', 'win-shell-helper.ps1');
  const rawProc = spawn(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-MTA', '-ExecutionPolicy', 'Bypass', '-File', helperPath, '-ThumbWorker', '-IdleTimeoutMs', '10000'],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, WIN_EXPLORER_CACHE_DIR: cacheDir },
    }
  );
  const rawLines = [];
  try {
    const nextLine = () =>
      new Promise((resolve, reject) => {
        if (rawLines.length > 0) return resolve(rawLines.shift());
        const timer = setTimeout(() => reject(new Error('Timed out waiting for raw helper stdout line')), 15000);
        const onLine = (line) => {
          clearTimeout(timer);
          resolve(line);
        };
        waiters.push(onLine);
      });
    const waiters = [];
    let outBuf = '';
    rawProc.stdout.on('data', (chunk) => {
      outBuf += chunk.toString('utf8');
      const parts = outBuf.split(/\r?\n/);
      outBuf = parts.pop() || '';
      for (const p of parts) {
        if (!p.trim()) continue;
        if (waiters.length > 0) waiters.shift()(p);
        else rawLines.push(p);
      }
    });

    const readyLine = await nextLine();
    assert.equal(readyLine.startsWith('{'), true, `ready line must be raw JSON object, got: ${readyLine.slice(0, 60)}`);
    assert.equal(/^[\x20-\x7e]+$/.test(readyLine), true, 'ready line must be 100% pure printable ASCII');
    const readyObj = JSON.parse(readyLine);
    assert.equal(readyObj.ready, true);
    assert.equal(readyObj.mode, 'thumb');

    // Send ASCII-escaped JSON request for make_image_thumb on CJK+emoji path.
    const thumbReq = JSON.stringify({ id: 1, action: 'make_image_thumb', path: unicodePng, maxDim: 64 }).replace(
      /[\u007f-\uffff]/g,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
    );
    rawProc.stdin.write(`${thumbReq}\n`);
    const thumbLine = await nextLine();
    assert.equal(thumbLine.startsWith('{'), true, 'thumbnail response must be single-line JSON');
    assert.equal(/^[\x20-\x7e]+$/.test(thumbLine), true, 'thumbnail response must be 100% pure printable ASCII');
    assert.equal(thumbLine.includes('"dataUrl":"data:image/'), true, 'dataUrl must appear verbatim without Base64 re-wrapping');
    const thumbObj = JSON.parse(thumbLine);
    assert.equal(thumbObj.id, 1);
    assert.equal(thumbObj.ok, true);
    assert.equal(thumbObj.origWidth, 1);
    assert.equal(thumbObj.origHeight, 1);
  } finally {
    if (!rawProc.killed) {
      try { rawProc.kill(); } catch {}
    }
  }

  // 2) MTA -ThumbWorker via WinShellWorker: list_dir_fast, make_image_thumb, is_cloud_placeholder, STA-action guard, and idle auto-exit!
  const thumbWorker = new WinShellWorker({
    apartment: 'MTA',
    extraArgs: ['-ThumbWorker'],
    idleTimeoutMs: 1200,
    cacheDir,
  });
  assert.ok(thumbWorker.args.includes('-MTA'));
  assert.equal(thumbWorker.args.includes('-STA'), false);
  assert.ok(thumbWorker.args.includes('-ThumbWorker'));

  try {
    const ping = await thumbWorker.send('ping');
    assert.equal(ping.ok, true);
    assert.equal(ping.mode, 'thumb');

    // list_dir_fast with includeHidden=false excludes dotfile, +H, +S.
    const visibleRes = await thumbWorker.send('list_dir_fast', { path: scanDir, includeHidden: false });
    assert.equal(visibleRes.ok, true);
    assert.equal(visibleRes.truncated, false);
    const visibleNames = visibleRes.entries.map((e) => e.name).sort();
    assert.deepEqual(visibleNames, ['alpha.txt', 'sub_dir', 'sub_junction', '图片_🚀.png'].sort());

    const alphaEntry = visibleRes.entries.find((e) => e.name === 'alpha.txt');
    const alphaStat = fs.statSync(normalFile);
    assert.equal(alphaEntry.isDirectory, false);
    assert.equal(alphaEntry.isHidden, false);
    assert.equal(alphaEntry.isSystem, false);
    assert.equal(alphaEntry.size, 14);
    assert.ok(Math.abs(alphaEntry.mtimeMs - alphaStat.mtimeMs) < 1000, `mtimeMs mismatch: ${alphaEntry.mtimeMs} vs ${alphaStat.mtimeMs}`);
    assert.equal(alphaEntry.isSymlink, false);
    assert.equal(alphaEntry.reparseTag, 0);
    assert.equal(alphaEntry.isCloudPlaceholder, false);

    const subEntry = visibleRes.entries.find((e) => e.name === 'sub_dir');
    assert.equal(subEntry.isDirectory, true);
    assert.equal(subEntry.size, 0);

    const juncEntry = visibleRes.entries.find((e) => e.name === 'sub_junction');
    assert.equal(juncEntry.isDirectory, true);
    assert.equal(juncEntry.isSymlink, true);
    assert.equal(juncEntry.reparseTag, 0xa0000003);

    // list_dir_fast with includeHidden=true includes dotfile, +H, +S with accurate flags.
    const allRes = await thumbWorker.send('list_dir_fast', { path: scanDir, includeHidden: true });
    assert.equal(allRes.ok, true);
    const byName = new Map(allRes.entries.map((e) => [e.name, e]));
    assert.equal(byName.get('.dot-hidden')?.isHidden, true);
    assert.equal(byName.get('ntfs-hidden.txt')?.isHidden, true);
    assert.equal(byName.get('ntfs-system.txt')?.isSystem, true);

    // list_dir_fast maxEntries truncation check.
    const cappedRes = await thumbWorker.send('list_dir_fast', { path: scanDir, includeHidden: true, maxEntries: 2 });
    assert.equal(cappedRes.ok, true);
    assert.equal(cappedRes.entries.length, 2);
    assert.equal(cappedRes.truncated, true);

    // is_cloud_placeholder works in -ThumbWorker mode.
    const cloudRes = await thumbWorker.send('is_cloud_placeholder', { path: normalFile });
    assert.equal(cloudRes.ok, true);
    assert.equal(cloudRes.isCloudPlaceholder, false);

    // STA-only action is rejected cleanly in -ThumbWorker mode.
    await assert.rejects(
      () => thumbWorker.send('get_drives'),
      /Action not supported in ThumbWorker mode/
    );

    // Idle auto-exit: wait for PS process to self-terminate cleanly with code 0 after 1200ms idle!
    const procRef = thumbWorker.proc;
    assert.ok(procRef, 'thumbWorker must have a live child process before idle exit');
    const idleExitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ThumbWorker did not auto-exit after idle timeout')), 5000);
      procRef.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(idleExitCode, 0, 'ThumbWorker must auto-exit cleanly with exit code 0 on idle timeout');
    assert.equal(thumbWorker.proc, null);

    // On-demand respawn works seamlessly after clean idle exit.
    const pingAfterIdle = await thumbWorker.send('ping');
    assert.equal(pingAfterIdle.ok, true);
    assert.equal(pingAfterIdle.mode, 'thumb');
  } finally {
    await disposeWorkerAndWaitExit(thumbWorker);
    for (let i = 0; i < 15; i += 1) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  }
});

test('Batch 4C: Restart Manager find_locking_processes, resolve_lnk, make_shell_thumb, ocr_image, clipboard seq/history & launch_uri guards', { skip: SKIP_PS_SPAWN }, async () => {
  checkPowerShellHelper({ parseAst: true });
  const tmpDir = fs.realpathSync.native(makeTempDir('win-explorer-batch4c-'));
  const cacheDir = path.join(tmpDir, 'cache');
  const staWorker = new WinShellWorker({ cacheDir });
  const mtaWorker = new WinShellWorker({
    apartment: 'MTA',
    extraArgs: ['-ThumbWorker'],
    idleTimeoutMs: 15000,
    cacheDir,
  });
  let lockedFd = null;
  try {
    // 1) Restart Manager: lock a temp file from current Node process and verify BOTH STA and MTA workers report process.pid.
    const lockedFile = path.join(tmpDir, 'rm-locked.txt');
    fs.writeFileSync(lockedFile, 'held-by-node', 'utf8');
    lockedFd = fs.openSync(lockedFile, 'r+');

    const staLockRes = await staWorker.send('find_locking_processes', { paths: [lockedFile] }, 10000);
    assert.equal(staLockRes.ok, true);
    assert.ok(Array.isArray(staLockRes.processes));
    const staSelf = staLockRes.processes.find((p) => p.pid === process.pid);
    assert.ok(staSelf, `expected STA find_locking_processes to include current PID ${process.pid}, got ${JSON.stringify(staLockRes.processes)}`);
    assert.match(staSelf.name, /node/i);

    const mtaLockRes = await mtaWorker.send('find_locking_processes', { paths: [lockedFile] }, 10000);
    assert.equal(mtaLockRes.ok, true);
    const mtaSelf = mtaLockRes.processes.find((p) => p.pid === process.pid);
    assert.ok(mtaSelf, `expected MTA -ThumbWorker find_locking_processes to include current PID ${process.pid}`);

    fs.closeSync(lockedFd);
    lockedFd = null;
    const unlockedRes = await staWorker.send('find_locking_processes', { paths: [lockedFile] }, 10000);
    assert.equal(unlockedRes.ok, true);
    assert.equal(unlockedRes.processes.some((p) => p.pid === process.pid), false);

    // 2) .lnk shortcut creation + resolve_lnk roundtrip and guards.
    const lnkTarget = path.join(tmpDir, 'target-doc.txt');
    fs.writeFileSync(lnkTarget, 'shortcut target', 'utf8');
    const lnkPath = path.join(tmpDir, 'sample-link.lnk');
    const mkLnk = spawnSync(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-STA',
        '-Command',
        '$w = New-Object -ComObject WScript.Shell; $s = $w.CreateShortcut($env:LNK_PATH); $s.TargetPath = $env:LNK_TARGET; $s.Arguments = "--flag value"; $s.WorkingDirectory = $env:LNK_WD; $s.Description = "Batch4C Link"; $s.Save(); [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($s); [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($w)',
      ],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000,
        env: { ...process.env, LNK_PATH: lnkPath, LNK_TARGET: lnkTarget, LNK_WD: tmpDir },
      }
    );
    assert.equal(mkLnk.status, 0, mkLnk.stderr || mkLnk.stdout);

    const lnkRes = await staWorker.send('resolve_lnk', { path: lnkPath }, 10000);
    assert.equal(lnkRes.ok, true);
    assert.equal(lnkRes.targetPath.toLowerCase(), lnkTarget.toLowerCase());
    assert.equal(lnkRes.arguments, '--flag value');
    assert.equal(lnkRes.workingDirectory.toLowerCase(), tmpDir.toLowerCase());
    assert.equal(lnkRes.description, 'Batch4C Link');

    await assert.rejects(() => staWorker.send('resolve_lnk', { path: lnkTarget }, 5000), /Not a \.lnk shortcut/);
    await assert.rejects(
      () => staWorker.send('resolve_lnk', { path: path.join(tmpDir, 'missing.lnk') }, 5000),
      /Shortcut file does not exist/
    );

    // 3) IShellItemImageFactory make_shell_thumb: PNG succeeds, unknown extension rejects with NO_SHELL_THUMB.
    const thumbPng = path.join(tmpDir, 'shell-thumb-sample.png');
    const mkPng = spawnSync(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Add-Type -AssemblyName System.Drawing; $bmp = New-Object System.Drawing.Bitmap(120, 80); try { $g = [System.Drawing.Graphics]::FromImage($bmp); try { $g.Clear([System.Drawing.Color]::White); $brush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::Black); try { $font = New-Object System.Drawing.Font("Arial", 20, [System.Drawing.FontStyle]::Bold); try { $g.DrawString("HELLO 4C", $font, $brush, 5, 22) } finally { $font.Dispose() } } finally { $brush.Dispose() } } finally { $g.Dispose() }; $bmp.Save($env:OUT_PNG, [System.Drawing.Imaging.ImageFormat]::Png) } finally { $bmp.Dispose() }',
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 15000, env: { ...process.env, OUT_PNG: thumbPng } }
    );
    assert.equal(mkPng.status, 0, mkPng.stderr || mkPng.stdout);

    const shellThumb = await staWorker.send('make_shell_thumb', { path: thumbPng, maxEdge: 96 }, 10000);
    assert.equal(shellThumb.ok, true);
    assert.equal(shellThumb.dataUrl.startsWith('data:image/png;base64,'), true);
    assert.ok(shellThumb.width > 0 && shellThumb.width <= 96);
    assert.ok(shellThumb.height > 0 && shellThumb.height <= 96);

    const noThumbFile = path.join(tmpDir, 'opaque.winexplorer_no_thumb_xyz');
    fs.writeFileSync(noThumbFile, 'raw bytes', 'utf8');
    await assert.rejects(
      () => staWorker.send('make_shell_thumb', { path: noThumbFile, maxEdge: 96 }, 10000),
      /NO_SHELL_THUMB/
    );
    await assert.rejects(
      () => staWorker.send('make_shell_thumb', { path: path.join(tmpDir, 'missing-thumb.png'), maxEdge: 96 }, 5000),
      /Path does not exist/
    );
    const ps1Src = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'win-shell-helper.ps1'), 'utf8');
    const thumbMethodStart = ps1Src.indexOf('public static ShellThumbResult MakeShellThumbnailPng(string path, int maxEdge, bool allowIconFallback)');
    const cloudGuardIdx = ps1Src.indexOf('if (IsCloudPlaceholder(shellPath))', thumbMethodStart);
    const createItemIdx = ps1Src.indexOf('SHCreateItemImageFactoryFromParsingName(', thumbMethodStart);
    assert.ok(
      thumbMethodStart > 0 && cloudGuardIdx > thumbMethodStart && createItemIdx > cloudGuardIdx,
      'MakeShellThumbnailPng must check IsCloudPlaceholder before invoking SHCreateItemImageFactoryFromParsingName'
    );

    // 4) Windows.Media.Ocr ocr_image (via MTA -ThumbWorker): recognizes text or reports OCR_UNAVAILABLE cleanly.
    const ocrPng = path.join(tmpDir, 'ocr-sample.png');
    const mkOcrPng = spawnSync(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Add-Type -AssemblyName System.Drawing; $bmp = New-Object System.Drawing.Bitmap(360, 120); try { $g = [System.Drawing.Graphics]::FromImage($bmp); try { $g.Clear([System.Drawing.Color]::White); $brush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::Black); try { $font = New-Object System.Drawing.Font("Arial", 36, [System.Drawing.FontStyle]::Bold); try { $g.DrawString("HELLO 2026", $font, $brush, 16, 30) } finally { $font.Dispose() } } finally { $brush.Dispose() } } finally { $g.Dispose() }; $bmp.Save($env:OUT_PNG, [System.Drawing.Imaging.ImageFormat]::Png) } finally { $bmp.Dispose() }',
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 15000, env: { ...process.env, OUT_PNG: ocrPng } }
    );
    assert.equal(mkOcrPng.status, 0, mkOcrPng.stderr || mkOcrPng.stdout);

    try {
      const ocrRes = await mtaWorker.send('ocr_image', { path: ocrPng }, 15000);
      assert.equal(ocrRes.ok, true);
      assert.equal(typeof ocrRes.text, 'string');
      assert.equal(typeof ocrRes.language, 'string');
      assert.equal(Number.isInteger(ocrRes.lineCount), true);
      assert.match(ocrRes.text, /HELLO|2026/i);
    } catch (err) {
      assert.match(err.message, /OCR_UNAVAILABLE:/);
    }
    await assert.rejects(
      () => mtaWorker.send('ocr_image', { path: path.join(tmpDir, 'missing.png') }, 5000),
      /Image file does not exist/
    );

    // 5) get_clipboard_seq, launch_uri strict ms-screenclip: guard, and get_clipboard_history graceful response.
    const seqRes = await staWorker.send('get_clipboard_seq', {}, 5000);
    assert.equal(seqRes.ok, true);
    assert.equal(Number.isInteger(seqRes.seq), true);

    await assert.rejects(
      () => staWorker.send('launch_uri', { uri: 'https://example.com' }, 5000),
      /Unsupported URI scheme/
    );
    await assert.rejects(
      () => staWorker.send('launch_uri', { uri: 'ms-screenclip:\ncalc' }, 5000),
      /Unsupported URI scheme/
    );

    const histRes = await staWorker.send('get_clipboard_history', { limit: 5 }, 5000);
    assert.equal(histRes.ok, true);
    assert.equal(typeof histRes.enabled, 'boolean');
    assert.ok(Array.isArray(histRes.items));
    assert.ok(histRes.items.length <= 5);

    // 6) Reparse-tag-aware create_zip (skips junctions/symlinks without blanket ReparsePoint skip) & no-recall symlink cloud guard.
    const zipSrcDir = path.join(tmpDir, 'zip-src');
    const junctionTarget = path.join(tmpDir, 'junction-target');
    fs.mkdirSync(zipSrcDir, { recursive: true });
    fs.mkdirSync(junctionTarget, { recursive: true });
    fs.writeFileSync(path.join(zipSrcDir, 'keep.txt'), 'keep-me', 'utf8');
    fs.writeFileSync(path.join(junctionTarget, 'secret-outside.txt'), 'must-not-archive', 'utf8');
    const nestedJunction = path.join(zipSrcDir, 'linked-dir');
    fs.symlinkSync(junctionTarget, nestedJunction, 'junction');

    const zipGuardPath = path.join(tmpDir, 'reparse-guard.zip');
    const zipGuardRes = await staWorker.send('create_zip', { paths: [zipSrcDir, nestedJunction], destZip: zipGuardPath }, 20000);
    assert.equal(zipGuardRes.ok, true);
    assert.equal(zipGuardRes.entryCount, 1, 'create_zip must archive regular file and skip top-level + nested junctions');
    assert.equal(zipGuardRes.skippedCloud, 0);

    const createZipIdx = ps1Src.indexOf("if ($action -eq 'create_zip')");
    const createZipEndIdx = ps1Src.indexOf("if ($action -eq 'copy_image')", createZipIdx);
    const createZipBlock = ps1Src.slice(createZipIdx, createZipEndIdx);
    assert.ok(createZipBlock.includes('[WinExplorerNative]::IsSymlinkOrMountPoint($full)'));
    assert.ok(createZipBlock.includes('[WinExplorerNative]::IsCloudPlaceholder($full)'));
    assert.ok(createZipBlock.includes('[WinExplorerNative]::ListDirectoryFast($curDir, $true, 0)'));
    assert.ok(createZipBlock.includes('if ($child.isSymlink)'));
    assert.ok(createZipBlock.includes('if ($child.isCloudPlaceholder)'));
    assert.equal(createZipBlock.includes('IsReparsePoint'), false, 'create_zip must not skip all reparse points (breaks hydrated OneDrive files)');
    assert.equal(createZipBlock.includes('FileAttributes]::ReparsePoint'), false);

    assert.ok(ps1Src.includes('FILE_FLAG_OPEN_NO_RECALL'));
    assert.ok(ps1Src.includes('GetResolvedTargetAttributesNoRecall'));
    const isCloudIdx = ps1Src.indexOf('public static bool IsCloudPlaceholder(string path)');
    const isCloudSlice = ps1Src.slice(isCloudIdx, isCloudIdx + 600);
    assert.ok(
      isCloudSlice.includes('IsSymlinkOrMountPoint(path)') && isCloudSlice.includes('GetResolvedTargetAttributesNoRecall(path)'),
      'IsCloudPlaceholder must follow symlinks/junctions with no-recall handle inspection'
    );

    // Verify compiled WinExplorerNative C# methods directly against real file + junction + cloud attribute bitmasks.
    const psProbe = spawnSync(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        [
          "$dll = Get-ChildItem -Path $env:CACHE_DIR -Filter 'WinExplorerNative-*.dll' | Select-Object -First 1;",
          "if (-not $dll) { throw 'DLL not found' }",
          "[void][System.Reflection.Assembly]::Load([System.IO.File]::ReadAllBytes($dll.FullName));",
          "$res = @{",
          "  juncIsSym = [WinExplorerNative]::IsSymlinkOrMountPoint($env:JUNC_PATH);",
          "  fileIsSym = [WinExplorerNative]::IsSymlinkOrMountPoint($env:FILE_PATH);",
          "  dirIsSym = [WinExplorerNative]::IsSymlinkOrMountPoint($env:DIR_PATH);",
          "  hydratedCloudAttr = [WinExplorerNative]::IsCloudPlaceholderAttributes([uint32]0x00000420);",
          "  recallDataAttr = [WinExplorerNative]::IsCloudPlaceholderAttributes([uint32]0x00400420);",
          "  recallOpenAttr = [WinExplorerNative]::IsCloudPlaceholderAttributes([uint32]0x00040420);",
          "  offlineReparseAttr = [WinExplorerNative]::IsCloudPlaceholderAttributes([uint32]0x00001420);",
          "  resolvedLen = [WinExplorerNative]::GetResolvedFileLengthNoRecall($env:FILE_PATH);",
          "  juncTargetAttr = [WinExplorerNative]::GetResolvedTargetAttributesNoRecall($env:JUNC_PATH);",
          "};",
          "$res | ConvertTo-Json -Compress",
        ].join(' '),
      ],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000,
        env: {
          ...process.env,
          CACHE_DIR: cacheDir,
          JUNC_PATH: nestedJunction,
          FILE_PATH: path.join(zipSrcDir, 'keep.txt'),
          DIR_PATH: zipSrcDir,
        },
      }
    );
    assert.equal(psProbe.status, 0, psProbe.stderr || psProbe.stdout);
    const nativeCheck = JSON.parse(psProbe.stdout.trim());
    assert.equal(nativeCheck.juncIsSym, true);
    assert.equal(nativeCheck.fileIsSym, false);
    assert.equal(nativeCheck.dirIsSym, false);
    assert.equal(nativeCheck.hydratedCloudAttr, false, 'plain FILE_ATTRIBUTE_REPARSE_POINT (hydrated OneDrive) must not be treated as cloud placeholder');
    assert.equal(nativeCheck.recallDataAttr, true);
    assert.equal(nativeCheck.recallOpenAttr, true);
    assert.equal(nativeCheck.offlineReparseAttr, true);
    assert.equal(nativeCheck.resolvedLen, 7);
    assert.notEqual(nativeCheck.juncTargetAttr, 0xffffffff);
    assert.equal((nativeCheck.juncTargetAttr & 0x10) !== 0, true);
  } finally {
    if (lockedFd !== null) {
      try { fs.closeSync(lockedFd); } catch {}
    }
    await disposeWorkerAndWaitExit(staWorker);
    await disposeWorkerAndWaitExit(mtaWorker);
    for (let i = 0; i < 15; i += 1) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  }
});

test('Get-WinRtClipboardHistory and get_clipboard_files enforce shared 64 KiB text cap with surrogate-pair safety', { skip: SKIP_PS_SPAWN }, async () => {
  const ps1Path = path.join(PLUGIN_ROOT, 'server', 'win-shell-helper.ps1');
  const ps1 = fs.readFileSync(ps1Path, 'utf8');
  const readyMarker = "Write-JsonResponse @{ ready = $true; pid = $PID; mode = $(if ($ThumbWorker) { 'thumb' } else { 'shell' }) }";
  assert.equal(ps1.includes(readyMarker), true, 'win-shell-helper.ps1 must contain ready marker');
  assert.equal(ps1.includes('function Get-WinRtClipboardHistorySource'), true);
  assert.equal(ps1.includes('function Read-WinRtClipboardItemText'), true);

  // Stub only the WinRT history source / text reader and Read-ClipboardSnapshot in a temp copy so real
  // Get-WinRtClipboardHistory + Limit-ClipboardText + get_clipboard_files run end-to-end without OS clipboard state.
  const stubOverride = [
    'function Get-WinRtClipboardHistorySource {',
    '    $makeEntry = {',
    '        param([string]$id, [string]$payload)',
    '        $content = New-Object PSObject -Property @{ Payload = $payload }',
    '        $content | Add-Member -MemberType ScriptMethod -Name Contains -Value { param($fmt) return ($fmt -eq "Text") }',
    '        $ts = [DateTimeOffset]::FromUnixTimeMilliseconds(1700000000000)',
    '        return (New-Object PSObject -Property @{ Id = $id; Timestamp = $ts; Content = $content })',
    '    }',
    '    $hugeText = ("A" * 200000)',
    '    $exact64k = ("B" * 65536)',
    '    $surrogateBoundary = ("C" * 65535) + ([char]0xD83D) + ([char]0xDE80) + "TAIL"',
    '    $shortText = "hello clipboard history"',
    '    return @{',
    '        enabled = $true',
    '        status = "Success"',
    '        items = @(',
    '            (& $makeEntry "huge-200k" $hugeText),',
    '            (& $makeEntry "exact-64k" $exact64k),',
    '            (& $makeEntry "surrogate-64k" $surrogateBoundary),',
    '            (& $makeEntry "short-1" $shortText)',
    '        )',
    '        textFmt = "Text"',
    '        bmpFmt = "Bitmap"',
    '    }',
    '}',
    'function Read-WinRtClipboardItemText($content) {',
    '    return [string]$content.Payload',
    '}',
    'function Read-ClipboardSnapshot([string]$imageDir, [bool]$preferText = $false) {',
    '    if ($imageDir -eq "SURROGATE") {',
    '        return @{ kind = "text"; text = (("D" * 65535) + ([char]0xD83D) + ([char]0xDE80) + "Z") }',
    '    }',
    '    return @{ kind = "text"; text = ("E" * 90000) }',
    '}',
    '',
  ].join('\n');

  const tmpDir = makeTempDir('win-explorer-cliphist-cap-');
  const stubScript = path.join(tmpDir, 'win-shell-helper-cliphist-stub.ps1');
  fs.writeFileSync(stubScript, ps1.replace(readyMarker, `${stubOverride}${readyMarker}`), 'utf8');

  const worker = new WinShellWorker(stubScript);
  try {
    // 1) Listing only returns 240-char previews and null materialized without blowing up response size.
    const listRes = await worker.send('get_clipboard_history', { limit: 10 }, 5000);
    assert.equal(listRes.ok, true);
    assert.equal(listRes.enabled, true);
    assert.equal(listRes.materialized, null);
    assert.equal(listRes.items.length, 4);
    assert.equal(listRes.items[0].id, 'huge-200k');
    assert.equal(listRes.items[0].kind, 'text');
    assert.equal(listRes.items[0].preview.length, 240);

    // 2) Materializing 200 KiB entry caps strictly at 65,536 chars with truncated=true and responds promptly.
    const t0 = Date.now();
    const hugeRes = await worker.send('get_clipboard_history', { limit: 4, materializeId: 'huge-200k' }, 4000);
    const elapsedMs = Date.now() - t0;
    assert.equal(hugeRes.ok, true);
    assert.equal(hugeRes.materialized.id, 'huge-200k');
    assert.equal(hugeRes.materialized.kind, 'text');
    assert.equal(hugeRes.materialized.text.length, 65536);
    assert.equal(hugeRes.materialized.truncated, true);
    assert.ok(elapsedMs < 3500, `capped clipboard history materialization must finish well within 4s timeout, took ${elapsedMs}ms`);

    // 3) Exact 65,536-char boundary does NOT mark truncated.
    const exactRes = await worker.send('get_clipboard_history', { limit: 4, materializeId: 'exact-64k' }, 4000);
    assert.equal(exactRes.ok, true);
    assert.equal(exactRes.materialized.text.length, 65536);
    assert.equal(exactRes.materialized.truncated, false);

    // 4) Surrogate pair straddling index 65535..65536 backs off by 1 char so no unpaired high surrogate is emitted.
    const surrRes = await worker.send('get_clipboard_history', { limit: 4, materializeId: 'surrogate-64k' }, 4000);
    assert.equal(surrRes.ok, true);
    assert.equal(surrRes.materialized.text.length, 65535);
    assert.equal(surrRes.materialized.truncated, true);
    const lastCodeUnit = surrRes.materialized.text.charCodeAt(surrRes.materialized.text.length - 1);
    assert.equal(lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff, false, 'truncated text must not end with unpaired high surrogate');

    // 5) Short text entry stays verbatim with truncated=false.
    const shortRes = await worker.send('get_clipboard_history', { limit: 4, materializeId: 'short-1' }, 4000);
    assert.equal(shortRes.ok, true);
    assert.equal(shortRes.materialized.text, 'hello clipboard history');
    assert.equal(shortRes.materialized.truncated, false);

    // 6) get_clipboard_files shares the exact same 64 KiB cap and surrogate-safe boundary.
    const clipBig = await worker.send('get_clipboard_files', { imageDir: 'BIG' }, 4000);
    assert.equal(clipBig.ok, true);
    assert.equal(clipBig.kind, 'text');
    assert.equal(clipBig.text.length, 65536);
    assert.equal(clipBig.truncated, true);

    const clipSurr = await worker.send('get_clipboard_files', { imageDir: 'SURROGATE' }, 4000);
    assert.equal(clipSurr.ok, true);
    assert.equal(clipSurr.kind, 'text');
    assert.equal(clipSurr.text.length, 65535);
    assert.equal(clipSurr.truncated, true);
  } finally {
    await disposeWorkerAndWaitExit(worker);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('STA WinShellWorker auto-exits cleanly on idle timeout and respawns on demand', { skip: SKIP_PS_SPAWN }, async () => {
  checkPowerShellHelper({ parseAst: true });
  const tmpDir = makeTempDir('win-explorer-sta-idle-');
  const cacheDir = path.join(tmpDir, 'cache');
  const staWorker = new WinShellWorker({
    idleTimeoutMs: 1200,
    cacheDir,
  });
  assert.equal(staWorker.apartment, 'STA');
  assert.ok(staWorker.args.includes('-STA'));
  assert.equal(staWorker.proc, null, 'STA worker must stay cold until first send()');

  try {
    const ping1 = await staWorker.send('ping');
    assert.equal(ping1.ok, true);
    assert.equal(ping1.mode, 'shell');

    const procRef = staWorker.proc;
    assert.ok(procRef, 'STA worker must hold a live child process immediately after send()');
    const idleExitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('STA worker did not auto-exit after idle timeout')), 5000);
      procRef.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(idleExitCode, 0, 'STA worker must auto-exit cleanly with exit code 0 on idle timeout');
    assert.equal(staWorker.proc, null);
    assert.equal(staWorker.isReady, false);

    const ping2 = await staWorker.send('ping');
    assert.equal(ping2.ok, true);
    assert.equal(ping2.mode, 'shell');
    assert.ok(staWorker.proc && staWorker.proc !== procRef, 'next send() after idle exit must respawn a fresh STA worker');
  } finally {
    await disposeWorkerAndWaitExit(staWorker);
    for (let i = 0; i < 15; i += 1) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  }
});

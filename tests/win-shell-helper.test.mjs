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

function makeMinimalOnePagePdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i += 1) {
    const num = i + 1;
    offsets[num] = Buffer.byteLength(out, 'ascii');
    out += `${num} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefStart = Buffer.byteLength(out, 'ascii');
  out += `xref\n0 ${objects.length + 1}\n`;
  out += '0000000000 65535 f \n';
  for (let num = 1; num <= objects.length; num += 1) {
    out += `${String(offsets[num]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(out, 'ascii');
}

test('win-shell-helper.ps1 is strictly pure ASCII for Windows PowerShell 5.1 locale safety', () => {
  checkPowerShellHelper({ parseAst: false });
  const ps1 = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'win-shell-helper.ps1'), 'utf8');
  assert.equal(ps1.includes('Microsoft.VisualBasic'), false, 'must use Win32 IFileOperation instead of VB FileSystem');
  assert.equal(ps1.includes('Format-GitBashCdArg'), true, 'Git Bash launch must quote --cd argument via helper');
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
    ps1.includes("Get-Command 'wt.exe' -CommandType Application"),
    true,
    'Start-WtInDir must constrain Get-Command to Application'
  );
  assert.equal(ps1.includes('SetThreadErrorMode'), true, 'must suppress critical error dialogs on STA startup');
  assert.equal(ps1.includes('StartParentWatchdog'), true, 'must support parent-process exit watchdog');
  assert.equal(ps1.includes('IsCloudPlaceholder'), true, 'must guard OneDrive cloud-only placeholders before opening files');
  assert.equal(ps1.includes('FileShare.Delete'), true, 'OpenFileRead must include FileShare.Delete');
  assert.equal(ps1.includes('GetShortPathNameW'), true, 'ToShellPath must support 8.3 short-path fallback for >=260 paths');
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

test('render_pdf_page renders live WinRT PNG without COM handle leak, supports long paths, and isolates corrupt PDFs', { skip: SKIP_PS_SPAWN }, async () => {
  const worker = new WinShellWorker();
  const tmpDir = fs.realpathSync.native(makeTempDir('win-explorer-pdf-live-'));
  try {
    const initPing = await worker.send('ping');
    assert.equal(initPing.ok, true);
    const workerPid = worker.proc?.pid;
    assert.ok(Number.isInteger(workerPid) && workerPid > 0, 'worker PID should be active');

    // 1) Minimal valid 1-page PDF renders via Windows.Data.Pdf.PdfDocument and releases all COM/file handles immediately.
    const pdfPath = path.join(tmpDir, 'minimal-one-page.pdf');
    fs.writeFileSync(pdfPath, makeMinimalOnePagePdf());
    const rendered = await worker.send('render_pdf_page', { path: pdfPath, pageIndex: 0, maxDim: 160 }, 25000);
    assert.equal(rendered.ok, true);
    assert.equal(rendered.pageCount, 1);
    assert.equal(rendered.pageIndex, 0);
    assert.equal(rendered.isPasswordProtected, false);
    assert.ok(
      typeof rendered.dataUrl === 'string' && rendered.dataUrl.startsWith('data:image/png;base64,'),
      'render_pdf_page must return a PNG data URL'
    );
    assert.ok(rendered.width > 0 && rendered.height > 0);

    const renamedPdf = path.join(tmpDir, 'minimal-one-page-renamed.pdf');
    fs.renameSync(pdfPath, renamedPdf);
    fs.unlinkSync(renamedPdf);
    assert.equal(fs.existsSync(pdfPath), false);
    assert.equal(fs.existsSync(renamedPdf), false);

    // 2) Long-path PDF (>=260 chars via \\?\ extended prefix) renders cleanly and releases its handle.
    const seg = 'pdfseg_'.repeat(12);
    const deepDir = path.join(tmpDir, seg, seg, seg);
    const extDeepDir = `\\\\?\\${deepDir}`;
    fs.mkdirSync(extDeepDir, { recursive: true });
    const longPdf = path.join(deepDir, 'long-doc.pdf');
    const extLongPdf = `\\\\?\\${longPdf}`;
    const extLongRenamed = `\\\\?\\${path.join(deepDir, 'long-doc-renamed.pdf')}`;
    assert.ok(longPdf.length >= 260, `expected >=260 char PDF path, got ${longPdf.length}`);
    fs.writeFileSync(extLongPdf, makeMinimalOnePagePdf());

    const longRendered = await worker.send('render_pdf_page', { path: extLongPdf, pageIndex: 0, maxDim: 160 }, 25000);
    assert.equal(longRendered.ok, true);
    assert.equal(longRendered.pageCount, 1);
    assert.ok(longRendered.dataUrl.startsWith('data:image/png;base64,'));
    fs.renameSync(extLongPdf, extLongRenamed);
    fs.unlinkSync(extLongRenamed);

    // 3) Corrupted PDF returns a clean error without leaking handles or crashing the persistent worker.
    const corruptPdf = path.join(tmpDir, 'corrupt.pdf');
    fs.writeFileSync(corruptPdf, Buffer.from('%PDF-1.4\n<<<CORRUPTED_PDF_STREAM>>>\x00\xff\xfe', 'latin1'));
    await assert.rejects(
      () => worker.send('render_pdf_page', { path: corruptPdf, pageIndex: 0, maxDim: 160 }, 25000),
      (err) => err instanceof Error && err.fromHelper === true && err.message.length > 0
    );
    fs.unlinkSync(corruptPdf);

    // Immediately verify the exact same worker process is alive and handles both ping and a valid render.
    const pingAfter = await worker.send('ping');
    assert.equal(pingAfter.ok, true);
    assert.equal(worker.proc?.pid, workerPid, 'corrupted PDF must not kill or respawn the persistent PowerShell worker');

    const recoveryPdf = path.join(tmpDir, 'recovery.pdf');
    fs.writeFileSync(recoveryPdf, makeMinimalOnePagePdf());
    const recovered = await worker.send('render_pdf_page', { path: recoveryPdf, pageIndex: 0, maxDim: 160 }, 25000);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.pageCount, 1);
    assert.ok(recovered.dataUrl.startsWith('data:image/png;base64,'));
    fs.unlinkSync(recoveryPdf);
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
  const readyMarker = 'Write-B64Response @{ ready = $true; pid = $PID }';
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
      'Add-Type -TypeDefinition $code -Language CSharp',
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
            const msg = JSON.parse(Buffer.from(line.trim(), 'base64').toString('utf8'));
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

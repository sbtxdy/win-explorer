# Persistent STA helper for Win32 Shell reveal/open/clipboard/terminal/drive operations.
# Pure ASCII source so Windows PowerShell 5.1 parses it identically under any locale.
# Protocol: one Base64(UTF-8 JSON) request per stdin line -> one Base64(UTF-8 JSON) response per stdout line.

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$code = @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;

public static class WinExplorerNative {
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr ILCreateFromPathW(string pszPath);

    [DllImport("shell32.dll")]
    public static extern void ILFree(IntPtr pidl);

    [DllImport("shell32.dll")]
    public static extern int SHOpenFolderAndSelectItems(
        IntPtr pidlFolder,
        uint cidl,
        [MarshalAs(UnmanagedType.LPArray)] IntPtr[] apidl,
        uint dwFlags
    );

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr ShellExecuteW(
        IntPtr hwnd,
        string lpOperation,
        string lpFile,
        string lpParameters,
        string lpDirectory,
        int nShowCmd
    );

    [DllImport("kernel32.dll")]
    public static extern uint GetLogicalDrives();

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    public static extern uint GetDriveTypeW(string lpRootPathName);

    [DllImport("user32.dll")]
    public static extern bool AllowSetForegroundWindow(int dwProcessId);

    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentThreadId();

    [DllImport("user32.dll")]
    public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("user32.dll")]
    public static extern bool BringWindowToTop(IntPtr hWnd);

    public const int ASFW_ANY = -1;
    public const int SW_SHOWNORMAL = 1;
    public const int SW_RESTORE = 9;

    public const uint DRIVE_REMOVABLE = 2;
    public const uint DRIVE_FIXED = 3;
    public const uint DRIVE_REMOTE = 4;
    public const uint DRIVE_RAMDISK = 6;

    public static string[] ListDrivesCompact() {
        uint mask = GetLogicalDrives();
        List<string> list = new List<string>();
        // C: (2) through Z: (25)
        for (int i = 2; i < 26; i++) {
            if ((mask & (1u << i)) == 0) continue;
            char letter = (char)('A' + i);
            string root = letter + ":\\";
            uint dt = GetDriveTypeW(root);
            if (dt == DRIVE_FIXED || dt == DRIVE_RAMDISK) {
                list.Add(letter + "|fixed");
            } else if (dt == DRIVE_REMOVABLE) {
                // Local removable check avoids empty card reader slots
                if (Directory.Exists(root)) {
                    list.Add(letter + "|removable");
                }
            } else if (dt == DRIVE_REMOTE) {
                // Avoid blocking I/O on offline mapped network drives
                list.Add(letter + "|network");
            }
        }
        return list.ToArray();
    }

    public static long OpenItem(string path, string workDir, out string mode) {
        AllowSetForegroundWindow(ASFW_ANY);
        long rc = ShellExecuteW(IntPtr.Zero, null, path, null, workDir, SW_SHOWNORMAL).ToInt64();
        if (rc > 32) {
            mode = "shell_open";
            return rc;
        }
        // SE_ERR_NOASSOC (31) or SE_ERR_ASSOCINCOMPLETE (27): open Windows "Open With" dialog.
        if (rc == 31 || rc == 27) {
            AllowSetForegroundWindow(ASFW_ANY);
            long rcAs = ShellExecuteW(IntPtr.Zero, "openas", path, null, workDir, SW_SHOWNORMAL).ToInt64();
            if (rcAs > 32) {
                mode = "openas";
                return rcAs;
            }
            AllowSetForegroundWindow(ASFW_ANY);
            long rcDll = ShellExecuteW(IntPtr.Zero, "open", "rundll32.exe", "shell32.dll,OpenAs_RunDLL " + path, workDir, SW_SHOWNORMAL).ToInt64();
            if (rcDll > 32) {
                mode = "openas";
                return rcDll;
            }
            mode = "error";
            return rcDll;
        }
        mode = "error";
        return rc;
    }

    public static int RevealItem(string path) {
        IntPtr pidl = ILCreateFromPathW(path);
        if (pidl == IntPtr.Zero) {
            return unchecked((int)0x80070002);
        }
        try {
            AllowSetForegroundWindow(ASFW_ANY);
            return SHOpenFolderAndSelectItems(pidl, 0, null, 0);
        } finally {
            ILFree(pidl);
        }
    }

    public static void FocusWindow(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return;
        if (IsIconic(hWnd)) {
            ShowWindow(hWnd, SW_RESTORE);
        }
        IntPtr fg = GetForegroundWindow();
        if (fg == hWnd) return;
        uint curTid = GetCurrentThreadId();
        uint dummy;
        uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummy) : 0;
        bool attached = false;
        if (fgTid != 0 && fgTid != curTid) {
            attached = AttachThreadInput(curTid, fgTid, true);
        }
        try {
            BringWindowToTop(hWnd);
            SetForegroundWindow(hWnd);
        } finally {
            if (attached) {
                AttachThreadInput(curTid, fgTid, false);
            }
        }
    }
}
'@

Add-Type -TypeDefinition $code -Language CSharp

function Release-ComObj($obj) {
    if ($null -ne $obj -and [System.Runtime.InteropServices.Marshal]::IsComObject($obj)) {
        try {
            [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($obj)
        } catch {
            # Ignore already-released COM RCW
        }
    }
}

function Invoke-ClipboardWithRetry([scriptblock]$operation) {
    $delays = @(40, 55, 70, 85, 100)
    $lastError = $null
    for ($attempt = 0; $attempt -le $delays.Length; $attempt++) {
        try {
            & $operation
            return
        } catch {
            $lastError = $_
            if ($attempt -lt $delays.Length) {
                Start-Sleep -Milliseconds $delays[$attempt]
            }
        }
    }
    throw $lastError.Exception
}

function Normalize-WinPath([string]$p) {
    if ([string]::IsNullOrWhiteSpace($p)) { return '' }
    try {
        $full = [System.IO.Path]::GetFullPath($p)
        if ($full.Length -gt 3 -and $full.EndsWith('\')) {
            $full = $full.TrimEnd('\')
        }
        return $full.ToLowerInvariant()
    } catch {
        return $p.TrimEnd('\').ToLowerInvariant()
    }
}

function Focus-ExplorerFolder([string]$folderPath) {
    $normTarget = Normalize-WinPath $folderPath
    if (-not $normTarget) { return $false }
    $shell = $null
    $windows = $null
    $found = $false
    try {
        $shell = New-Object -ComObject Shell.Application
        $windows = $shell.Windows()
        $winList = @($windows)
        foreach ($win in $winList) {
            $doc = $null
            $folder = $null
            $self = $null
            try {
                if (-not $found) {
                    $doc = $win.Document
                    if ($null -ne $doc) {
                        $folder = $doc.Folder
                        if ($null -ne $folder) {
                            $self = $folder.Self
                            $selfPath = if ($null -ne $self) { $self.Path } else { $null }
                            if ($selfPath -and (Normalize-WinPath $selfPath) -eq $normTarget) {
                                $hwnd = [IntPtr][int64]$win.HWND
                                [WinExplorerNative]::FocusWindow($hwnd)
                                $found = $true
                            }
                        }
                    }
                }
            } catch {
                # Non-filesystem shell window
            } finally {
                Release-ComObj $self
                Release-ComObj $folder
                Release-ComObj $doc
                Release-ComObj $win
            }
        }
    } catch {
        # Ignore COM enumeration errors
    } finally {
        Release-ComObj $windows
        Release-ComObj $shell
    }
    return $found
}

function Open-ExplorerFolder([string]$folderPath) {
    # Give Explorer the target explicitly; multiple tabs may share the same HWND.
    [WinExplorerNative]::AllowSetForegroundWindow([WinExplorerNative]::ASFW_ANY) | Out-Null
    $rc = [WinExplorerNative]::ShellExecuteW([IntPtr]::Zero, 'open', $folderPath, $null, $folderPath, [WinExplorerNative]::SW_SHOWNORMAL).ToInt64()
    if ($rc -le 32) { throw ("ShellExecuteW failed with code {0}" -f $rc) }
    Focus-ExplorerFolder $folderPath | Out-Null
}

function Read-ClipboardPngBytes {
    foreach ($fmt in @('PNG', 'image/png')) {
        if (-not [System.Windows.Forms.Clipboard]::ContainsData($fmt)) { continue }
        $raw = [System.Windows.Forms.Clipboard]::GetData($fmt)
        if ($null -eq $raw) { continue }
        $bytes = $null
        try {
            if ($raw -is [byte[]]) {
                $bytes = $raw
            } elseif ($raw -is [System.IO.MemoryStream]) {
                $bytes = $raw.ToArray()
            } elseif ($raw -is [System.IO.Stream]) {
                if ($raw.CanSeek) { $raw.Position = 0 }
                $ms = New-Object System.IO.MemoryStream
                try {
                    $raw.CopyTo($ms)
                    $bytes = $ms.ToArray()
                } finally {
                    $ms.Dispose()
                }
            }
        } finally {
            if ($raw -is [System.IDisposable]) { $raw.Dispose() }
        }
        if (
            $null -ne $bytes -and $bytes.Length -ge 8 -and
            $bytes[0] -eq 0x89 -and $bytes[1] -eq 0x50 -and $bytes[2] -eq 0x4E -and $bytes[3] -eq 0x47 -and
            $bytes[4] -eq 0x0D -and $bytes[5] -eq 0x0A -and $bytes[6] -eq 0x1A -and $bytes[7] -eq 0x0A
        ) {
            return ,$bytes
        }
    }
    return $null
}

function Write-B64Response($obj) {
    $json = $obj | ConvertTo-Json -Compress -Depth 6
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    $b64 = [System.Convert]::ToBase64String($bytes)
    [Console]::Out.WriteLine($b64)
    [Console]::Out.Flush()
}

Write-B64Response @{ ready = $true; pid = $PID }

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $trimmed = $line.Trim()
    if (-not $trimmed) { continue }

    $reqId = $null
    try {
        $reqJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($trimmed))
        $req = $reqJson | ConvertFrom-Json
        $reqId = $req.id
        $action = [string]$req.action
        $target = if ($null -ne $req.path) { [string]$req.path } else { '' }

        if ($action -eq 'ping') {
            Write-B64Response @{ id = $reqId; ok = $true; action = 'ping'; compiled = $true }
            continue
        }

        if ($action -eq 'get_drives') {
            $rawDrives = [WinExplorerNative]::ListDrivesCompact()
            $drives = @()
            foreach ($item in $rawDrives) {
                $parts = $item.Split('|')
                if ($parts.Length -ge 2) {
                    $drives += @{
                        letter = $parts[0]
                        path = ($parts[0] + ':\')
                        driveType = $parts[1]
                    }
                }
            }
            Write-B64Response @{ id = $reqId; ok = $true; action = 'get_drives'; drives = $drives }
            continue
        }

        if ($action -eq 'reveal') {
            $full = [System.IO.Path]::GetFullPath($target)
            $root = [System.IO.Path]::GetPathRoot($full)
            $isDriveRoot = ($full.TrimEnd('\').Equals($root.TrimEnd('\'), [System.StringComparison]::OrdinalIgnoreCase))

            if ($isDriveRoot) {
                Open-ExplorerFolder $full
                Write-B64Response @{ id = $reqId; ok = $true; action = 'reveal'; mode = 'root' }
                continue
            }

            $hr = [WinExplorerNative]::RevealItem($full)
            if ($hr -ne 0) {
                throw ("SHOpenFolderAndSelectItems failed with HRESULT 0x{0:X8}" -f $hr)
            }
            $parentDir = [System.IO.Path]::GetDirectoryName($full)
            if ($parentDir) {
                Focus-ExplorerFolder $parentDir | Out-Null
            }
            Write-B64Response @{ id = $reqId; ok = $true; action = 'reveal'; mode = 'sh_select' }
            continue
        }

        if ($action -eq 'open_folder') {
            $full = [System.IO.Path]::GetFullPath($target)
            Open-ExplorerFolder $full
            Write-B64Response @{ id = $reqId; ok = $true; action = 'open_folder' }
            continue
        }

        if ($action -eq 'open') {
            $full = [System.IO.Path]::GetFullPath($target)
            if (-not ([System.IO.File]::Exists($full) -or [System.IO.Directory]::Exists($full))) {
                throw "Path does not exist: $full"
            }
            $workDir = if ([System.IO.Directory]::Exists($full)) { $full } else { [System.IO.Path]::GetDirectoryName($full) }
            $openMode = ''
            $rc = [WinExplorerNative]::OpenItem($full, $workDir, [ref]$openMode)
            if ($rc -le 32) {
                throw ("ShellExecuteW failed with code {0}" -f $rc)
            }
            Write-B64Response @{ id = $reqId; ok = $true; action = 'open'; mode = $openMode }
            continue
        }

        if ($action -eq 'open_terminal') {
            $full = [System.IO.Path]::GetFullPath($target)
            if ([System.IO.File]::Exists($full)) {
                $full = [System.IO.Path]::GetDirectoryName($full)
            }
            if (-not [System.IO.Directory]::Exists($full)) {
                throw "Directory does not exist: $full"
            }
            [WinExplorerNative]::AllowSetForegroundWindow([WinExplorerNative]::ASFW_ANY) | Out-Null
            $wt = Get-Command 'wt.exe' -ErrorAction SilentlyContinue
            if ($null -ne $wt) {
                $wtDir = $full
                if ($wtDir.Length -gt 3) {
                    $wtDir = $wtDir.TrimEnd('\')
                } elseif ($wtDir.EndsWith('\')) {
                    $wtDir = $wtDir + '\'
                }
                # Escape semicolons because wt.exe parses ';' as a subcommand delimiter even inside quotes.
                $wtDirEscaped = $wtDir.Replace(';', '\;')
                $argStr = '-d "' + $wtDirEscaped + '"'
                $rc = [WinExplorerNative]::ShellExecuteW([IntPtr]::Zero, 'open', $wt.Source, $argStr, $full, [WinExplorerNative]::SW_SHOWNORMAL).ToInt64()
                if ($rc -gt 32) {
                    Write-B64Response @{ id = $reqId; ok = $true; action = 'open_terminal'; engine = 'wt' }
                    continue
                }
            }
            $pwsh = Get-Command 'pwsh.exe' -CommandType Application -ErrorAction SilentlyContinue
            if ($null -ne $pwsh) {
                try {
                    Start-Process -FilePath $pwsh.Source -WorkingDirectory $full -WindowStyle Normal
                    Write-B64Response @{ id = $reqId; ok = $true; action = 'open_terminal'; engine = 'pwsh' }
                    continue
                } catch {
                    # Fall through to the built-in Windows PowerShell host.
                }
            }
            Start-Process -FilePath 'powershell.exe' -WorkingDirectory $full -WindowStyle Normal
            Write-B64Response @{ id = $reqId; ok = $true; action = 'open_terminal'; engine = 'powershell' }
            continue
        }

        if ($action -eq 'copy_file') {
            $rawList = @()
            if ($null -ne $req.paths) {
                foreach ($p in @($req.paths)) {
                    if ($null -ne $p -and -not [string]::IsNullOrWhiteSpace([string]$p)) {
                        $rawList += [string]$p
                    }
                }
            }
            if ($rawList.Count -eq 0 -and -not [string]::IsNullOrWhiteSpace($target)) {
                $rawList += $target
            }
            if ($rawList.Count -eq 0) {
                throw 'No paths provided for copy_file'
            }
            $col = New-Object System.Collections.Specialized.StringCollection
            $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
            $skipped = 0
            foreach ($itemPath in $rawList) {
                try { $full = [System.IO.Path]::GetFullPath($itemPath) }
                catch { $skipped++; continue }
                if (-not $seen.Add($full)) { continue }
                if (-not ([System.IO.File]::Exists($full) -or [System.IO.Directory]::Exists($full))) {
                    $skipped++
                    continue
                }
                [void]$col.Add($full)
            }
            if ($col.Count -eq 0) { throw ("Path does not exist: " + $rawList[0]) }
            Invoke-ClipboardWithRetry { [System.Windows.Forms.Clipboard]::SetFileDropList($col) }
            Write-B64Response @{ id = $reqId; ok = $true; action = 'copy_file'; count = $col.Count; skipped = $skipped; paths = @($col) }
            continue
        }

        if ($action -eq 'copy_text') {
            $textVal = if ($null -ne $req.text) { [string]$req.text } else { $target }
            if ($textVal.Length -eq 0) {
                Invoke-ClipboardWithRetry { [System.Windows.Forms.Clipboard]::Clear() }
            } else {
                Invoke-ClipboardWithRetry {
                    [System.Windows.Forms.Clipboard]::SetText($textVal, [System.Windows.Forms.TextDataFormat]::UnicodeText)
                }
            }
            Write-B64Response @{ id = $reqId; ok = $true; action = 'copy_text' }
            continue
        }

        if ($action -eq 'get_clipboard_files') {
            $imageDir = if ($null -ne $req.imageDir) { [string]$req.imageDir } else { '' }
            $result = @{
                id = $reqId
                ok = $true
                action = 'get_clipboard_files'
                kind = 'empty'
                paths = @()
                text = ''
            }
            $snapshot = Invoke-ClipboardWithRetry {
                if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {
                    return @{ kind = 'files'; paths = [System.Windows.Forms.Clipboard]::GetFileDropList() }
                }
                if ($imageDir) {
                    $pngBytes = Read-ClipboardPngBytes
                    if ($null -ne $pngBytes -and $pngBytes.Length -gt 0) {
                        return @{ kind = 'png_bytes'; bytes = $pngBytes }
                    }
                    if ([System.Windows.Forms.Clipboard]::ContainsImage()) {
                        $img = [System.Windows.Forms.Clipboard]::GetImage()
                        if ($null -ne $img) {
                            return @{ kind = 'image'; image = $img }
                        }
                    }
                }
                if ([System.Windows.Forms.Clipboard]::ContainsText()) {
                    return @{ kind = 'text'; text = [System.Windows.Forms.Clipboard]::GetText([System.Windows.Forms.TextDataFormat]::UnicodeText) }
                }
                return @{ kind = 'empty' }
            }
            if ($snapshot.kind -eq 'files') {
                $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
                $out = New-Object 'System.Collections.Generic.List[string]'
                foreach ($item in $snapshot.paths) {
                    if ([string]::IsNullOrWhiteSpace([string]$item)) { continue }
                    try {
                        if (-not [System.IO.Path]::IsPathRooted([string]$item)) { continue }
                        $full = [System.IO.Path]::GetFullPath([string]$item)
                    } catch { continue }
                    if ($seen.Add($full)) { $out.Add($full) }
                }
                $result.kind = 'files'
                $result.paths = $out.ToArray()
            } elseif ($snapshot.kind -eq 'png_bytes' -and $null -ne $snapshot.bytes) {
                [void][System.IO.Directory]::CreateDirectory($imageDir)
                $stamp = [DateTime]::Now.ToString('yyyyMMdd-HHmmss')
                $suffix = [Guid]::NewGuid().ToString('N').Substring(0, 6)
                $outFile = [System.IO.Path]::Combine($imageDir, ('clipboard-' + $stamp + '-' + $suffix + '.png'))
                [System.IO.File]::WriteAllBytes($outFile, [byte[]]$snapshot.bytes)
                $result.kind = 'image'
                $result.paths = @($outFile)
            } elseif ($snapshot.kind -eq 'image' -and $null -ne $snapshot.image) {
                $img = $snapshot.image
                try {
                    [void][System.IO.Directory]::CreateDirectory($imageDir)
                    $stamp = [DateTime]::Now.ToString('yyyyMMdd-HHmmss')
                    $suffix = [Guid]::NewGuid().ToString('N').Substring(0, 6)
                    $outFile = [System.IO.Path]::Combine($imageDir, ('clipboard-' + $stamp + '-' + $suffix + '.png'))
                    $img.Save($outFile, [System.Drawing.Imaging.ImageFormat]::Png)
                    $result.kind = 'image'
                    $result.paths = @($outFile)
                } finally {
                    $img.Dispose()
                }
            } elseif ($snapshot.kind -eq 'text') {
                $maxTextLen = 65536
                $result.kind = 'text'
                $result.truncated = $snapshot.text.Length -gt $maxTextLen
                $result.text = if ($result.truncated) { $snapshot.text.Substring(0, $maxTextLen) } else { $snapshot.text }
            }
            Write-B64Response $result
            continue
        }

        Write-B64Response @{ id = $reqId; ok = $false; error = "Unknown action: $action" }
    } catch {
        Write-B64Response @{ id = $reqId; ok = $false; error = $_.Exception.Message }
    }
}

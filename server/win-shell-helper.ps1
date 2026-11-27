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
using System.Text;

[ComImport]
[Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IShellItem {
    [PreserveSig] int BindToHandler(IntPtr pbc, [In] ref Guid bhid, [In] ref Guid riid, out IntPtr ppv);
    [PreserveSig] int GetParent(out IShellItem ppsi);
    [PreserveSig] int GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    [PreserveSig] int GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    [PreserveSig] int Compare(IShellItem psi, uint hint, out int piOrder);
}

[ComImport]
[Guid("04b0f1a7-9490-44bc-96e1-4296a31252e2")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IFileOperationProgressSink {
    [PreserveSig] int StartOperations();
    [PreserveSig] int FinishOperations(int hrResult);
    [PreserveSig] int PreRenameItem(uint dwFlags, IntPtr psiItem, IntPtr pszNewName);
    [PreserveSig] int PostRenameItem(uint dwFlags, IntPtr psiItem, IntPtr pszNewName, int hrRename, IntPtr psiNewlyCreated);
    [PreserveSig] int PreMoveItem(uint dwFlags, IntPtr psiItem, IntPtr psiDestinationFolder, IntPtr pszNewName);
    [PreserveSig] int PostMoveItem(uint dwFlags, IntPtr psiItem, IntPtr psiDestinationFolder, IntPtr pszNewName, int hrMove, IntPtr psiNewlyCreated);
    [PreserveSig] int PreCopyItem(uint dwFlags, IntPtr psiItem, IntPtr psiDestinationFolder, IntPtr pszNewName);
    [PreserveSig] int PostCopyItem(uint dwFlags, IntPtr psiItem, IntPtr psiDestinationFolder, IntPtr pszNewName, int hrCopy, IntPtr psiNewlyCreated);
    [PreserveSig] int PreDeleteItem(uint dwFlags, IntPtr psiItem);
    [PreserveSig] int PostDeleteItem(uint dwFlags, IntPtr psiItem, int hrDelete, IntPtr psiNewlyCreated);
    [PreserveSig] int PreNewItem(uint dwFlags, IntPtr psiDestinationFolder, IntPtr pszNewName);
    [PreserveSig] int PostNewItem(uint dwFlags, IntPtr psiDestinationFolder, IntPtr pszNewName, IntPtr pszTemplateName, uint dwFileAttributes, int hrNew, IntPtr psiNewItem);
    [PreserveSig] int UpdateProgress(uint iWorkTotal, uint iWorkSoFar);
    [PreserveSig] int ResetTimer();
    [PreserveSig] int PauseTimer();
    [PreserveSig] int ResumeTimer();
}

public sealed class RecycleOnlyProgressSink : IFileOperationProgressSink {
    public const uint TSF_DELETE_RECYCLE_IF_POSSIBLE = 0x0080;
    public const int COPYENGINE_E_USER_CANCELLED = unchecked((int)0x80270000);
    public bool PermanentDeleteBlocked { get; private set; }

    public int StartOperations() { return 0; }
    public int FinishOperations(int hrResult) { return 0; }
    public int PreRenameItem(uint dwFlags, IntPtr psiItem, IntPtr pszNewName) { return 0; }
    public int PostRenameItem(uint dwFlags, IntPtr psiItem, IntPtr pszNewName, int hrRename, IntPtr psiNewlyCreated) { return 0; }
    public int PreMoveItem(uint dwFlags, IntPtr psiItem, IntPtr psiDestinationFolder, IntPtr pszNewName) { return 0; }
    public int PostMoveItem(uint dwFlags, IntPtr psiItem, IntPtr psiDestinationFolder, IntPtr pszNewName, int hrMove, IntPtr psiNewlyCreated) { return 0; }
    public int PreCopyItem(uint dwFlags, IntPtr psiItem, IntPtr psiDestinationFolder, IntPtr pszNewName) { return 0; }
    public int PostCopyItem(uint dwFlags, IntPtr psiItem, IntPtr psiDestinationFolder, IntPtr pszNewName, int hrCopy, IntPtr psiNewlyCreated) { return 0; }
    public int PreDeleteItem(uint dwFlags, IntPtr psiItem) {
        if ((dwFlags & TSF_DELETE_RECYCLE_IF_POSSIBLE) == 0) {
            PermanentDeleteBlocked = true;
            return COPYENGINE_E_USER_CANCELLED;
        }
        return 0;
    }
    public int PostDeleteItem(uint dwFlags, IntPtr psiItem, int hrDelete, IntPtr psiNewlyCreated) { return 0; }
    public int PreNewItem(uint dwFlags, IntPtr psiDestinationFolder, IntPtr pszNewName) { return 0; }
    public int PostNewItem(uint dwFlags, IntPtr psiDestinationFolder, IntPtr pszNewName, IntPtr pszTemplateName, uint dwFileAttributes, int hrNew, IntPtr psiNewItem) { return 0; }
    public int UpdateProgress(uint iWorkTotal, uint iWorkSoFar) { return 0; }
    public int ResetTimer() { return 0; }
    public int PauseTimer() { return 0; }
    public int ResumeTimer() { return 0; }
}

[ComImport]
[Guid("947aab5f-0a5c-4c13-b4d6-4bf7836fc9f8")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IFileOperation {
    [PreserveSig] int Advise([MarshalAs(UnmanagedType.Interface)] IFileOperationProgressSink pfops, out uint pdwCookie);
    [PreserveSig] int Unadvise(uint dwCookie);
    [PreserveSig] int SetOperationFlags(uint dwOperationFlags);
    [PreserveSig] int SetProgressMessage([MarshalAs(UnmanagedType.LPWStr)] string pszMessage);
    [PreserveSig] int SetProgressDialog(IntPtr popd);
    [PreserveSig] int SetProperties(IntPtr pproparray);
    [PreserveSig] int SetOwnerWindow(IntPtr hwndOwner);
    [PreserveSig] int ApplyPropertiesToItem(IShellItem psiItem);
    [PreserveSig] int ApplyPropertiesToItems(IntPtr punkItems);
    [PreserveSig] int RenameItem(IShellItem psiItem, [MarshalAs(UnmanagedType.LPWStr)] string pszNewName, IntPtr pfopsItem);
    [PreserveSig] int RenameItems(IntPtr pUnkItems, [MarshalAs(UnmanagedType.LPWStr)] string pszNewName);
    [PreserveSig] int MoveItem(IShellItem psiItem, IShellItem psiDestinationFolder, [MarshalAs(UnmanagedType.LPWStr)] string pszNewName, IntPtr pfopsItem);
    [PreserveSig] int MoveItems(IntPtr punkItems, IShellItem psiDestinationFolder);
    [PreserveSig] int CopyItem(IShellItem psiItem, IShellItem psiDestinationFolder, [MarshalAs(UnmanagedType.LPWStr)] string pszCopyName, IntPtr pfopsItem);
    [PreserveSig] int CopyItems(IntPtr punkItems, IShellItem psiDestinationFolder);
    [PreserveSig] int DeleteItem(IShellItem psiItem, IntPtr pfopsItem);
    [PreserveSig] int DeleteItems(IntPtr punkItems);
    [PreserveSig] int NewItem(IShellItem psiDestinationFolder, uint dwFileAttributes, [MarshalAs(UnmanagedType.LPWStr)] string pszName, [MarshalAs(UnmanagedType.LPWStr)] string pszTemplateName, IntPtr pfopsItem);
    [PreserveSig] int PerformOperations();
    [PreserveSig] int GetAnyOperationsAborted([MarshalAs(UnmanagedType.Bool)] out bool pfAnyOperationsAborted);
}

public static class WinExplorerNative {
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr ILCreateFromPathW(string pszPath);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
    public static extern int SHCreateItemFromParsingName(
        [MarshalAs(UnmanagedType.LPWStr)] string pszPath,
        IntPtr pbc,
        [In] ref Guid riid,
        [MarshalAs(UnmanagedType.Interface)] out IShellItem ppv
    );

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

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool GetVolumeInformationW(
        string lpRootPathName,
        StringBuilder lpVolumeNameBuffer,
        int nVolumeNameSize,
        out uint lpVolumeSerialNumber,
        out uint lpMaximumComponentLength,
        out uint lpFileSystemFlags,
        StringBuilder lpFileSystemNameBuffer,
        int nFileSystemNameSize
    );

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

    public static string GetVolumeLabelSafe(string root) {
        try {
            StringBuilder volName = new StringBuilder(261);
            StringBuilder fsName = new StringBuilder(261);
            uint serial;
            uint maxComp;
            uint flags;
            if (GetVolumeInformationW(root, volName, volName.Capacity, out serial, out maxComp, out flags, fsName, fsName.Capacity)) {
                string label = volName.ToString().Trim();
                if (label.Length > 0) {
                    return label.Replace("|", " ").Replace("\r", "").Replace("\n", "");
                }
            }
        } catch {
            // Ignore unreadable volume labels.
        }
        return "";
    }

    public static string[] ListDrivesCompact() {
        uint mask = GetLogicalDrives();
        List<string> list = new List<string>();
        // C: (2) through Z: (25)
        for (int i = 2; i < 26; i++) {
            if ((mask & (1u << i)) == 0) continue;
            char letter = (char)('A' + i);
            string root = letter + ":\\";
            uint dt = GetDriveTypeW(root);
            if (dt == DRIVE_FIXED) {
                list.Add(letter + "|fixed|" + GetVolumeLabelSafe(root));
            } else if (dt == DRIVE_RAMDISK) {
                list.Add(letter + "|ramdisk|" + GetVolumeLabelSafe(root));
            } else if (dt == DRIVE_REMOVABLE) {
                // Local removable check avoids empty card reader slots
                if (Directory.Exists(root)) {
                    list.Add(letter + "|removable|" + GetVolumeLabelSafe(root));
                }
            } else if (dt == DRIVE_REMOTE) {
                // Avoid blocking I/O on offline mapped network drives
                list.Add(letter + "|network|");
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

    private static readonly Guid CLSID_FileOperation = new Guid("3ad05575-8857-4850-9277-11b85bdb8e09");
    private static readonly Guid IID_IShellItem = new Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe");
    public const uint FOF_SILENT = 0x0004;
    public const uint FOF_NOCONFIRMATION = 0x0010;
    public const uint FOF_ALLOWUNDO = 0x0040;
    public const uint FOF_NOERRORUI = 0x0400;
    public const uint FOFX_RECYCLEONDELETE = 0x00080000;
    public const uint FOFX_EARLYFAILURE = 0x00100000;

    public static int RecycleItem(string path, out bool aborted) {
        aborted = false;
        if (string.IsNullOrWhiteSpace(path)) {
            return unchecked((int)0x80070057);
        }
        if (path.StartsWith("\\\\")) {
            return unchecked((int)0x80070032);
        }
        string root = Path.GetPathRoot(path);
        if (string.IsNullOrEmpty(root) || GetDriveTypeW(root) != DRIVE_FIXED) {
            return unchecked((int)0x80070032);
        }
        Type fileOpType = Type.GetTypeFromCLSID(CLSID_FileOperation, true);
        IFileOperation fileOp = null;
        IShellItem item = null;
        RecycleOnlyProgressSink sink = new RecycleOnlyProgressSink();
        uint adviseCookie = 0;
        bool advised = false;
        try {
            fileOp = (IFileOperation)Activator.CreateInstance(fileOpType);
            uint flags = FOF_SILENT | FOF_NOCONFIRMATION | FOF_ALLOWUNDO | FOF_NOERRORUI | FOFX_RECYCLEONDELETE | FOFX_EARLYFAILURE;
            int hr = fileOp.SetOperationFlags(flags);
            if (hr < 0) return hr;
            hr = fileOp.Advise(sink, out adviseCookie);
            if (hr < 0) return hr;
            advised = true;
            Guid iid = IID_IShellItem;
            hr = SHCreateItemFromParsingName(path, IntPtr.Zero, ref iid, out item);
            if (hr < 0 || item == null) {
                return hr < 0 ? hr : unchecked((int)0x80070002);
            }
            hr = fileOp.DeleteItem(item, IntPtr.Zero);
            if (hr < 0) return hr;
            hr = fileOp.PerformOperations();
            bool anyAborted = false;
            fileOp.GetAnyOperationsAborted(out anyAborted);
            aborted = anyAborted || sink.PermanentDeleteBlocked;
            if (sink.PermanentDeleteBlocked && hr >= 0) {
                return RecycleOnlyProgressSink.COPYENGINE_E_USER_CANCELLED;
            }
            return hr;
        } finally {
            if (advised && fileOp != null) {
                try { fileOp.Unadvise(adviseCookie); } catch {}
            }
            if (item != null && Marshal.IsComObject(item)) {
                try { Marshal.FinalReleaseComObject(item); } catch {}
            }
            if (fileOp != null && Marshal.IsComObject(fileOp)) {
                try { Marshal.FinalReleaseComObject(fileOp); } catch {}
            }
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

function Focus-ExplorerFolderWithRetry([string]$folderPath, [int]$maxRetries = 3, [int]$delayMs = 80) {
    if (Focus-ExplorerFolder $folderPath) { return $true }
    for ($i = 0; $i -lt $maxRetries; $i++) {
        [System.Threading.Thread]::Sleep($delayMs)
        if (Focus-ExplorerFolder $folderPath) { return $true }
    }
    return $false
}

function Open-ExplorerFolder([string]$folderPath) {
    # Give Explorer the target explicitly; multiple tabs may share the same HWND.
    [WinExplorerNative]::AllowSetForegroundWindow([WinExplorerNative]::ASFW_ANY) | Out-Null
    $rc = [WinExplorerNative]::ShellExecuteW([IntPtr]::Zero, 'open', $folderPath, $null, $folderPath, [WinExplorerNative]::SW_SHOWNORMAL).ToInt64()
    if ($rc -le 32) { throw ("ShellExecuteW failed with code {0}" -f $rc) }
    Focus-ExplorerFolderWithRetry $folderPath | Out-Null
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

function Find-GitBashExe {
    $cmd = Get-Command 'git-bash.exe' -CommandType Application -ErrorAction SilentlyContinue
    if ($null -ne $cmd -and [System.IO.File]::Exists($cmd.Source)) {
        return $cmd.Source
    }
    $candidates = @()
    if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'Git\git-bash.exe') }
    $pf86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
    if ($pf86) { $candidates += (Join-Path $pf86 'Git\git-bash.exe') }
    if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\Git\git-bash.exe') }
    $gitCmd = Get-Command 'git.exe' -CommandType Application -ErrorAction SilentlyContinue
    if ($null -ne $gitCmd -and $gitCmd.Source) {
        $gitDir = [System.IO.Path]::GetDirectoryName($gitCmd.Source)
        if ($gitDir) {
            $gitParent = [System.IO.Path]::GetDirectoryName($gitDir)
            if ($gitParent) { $candidates += (Join-Path $gitParent 'git-bash.exe') }
        }
    }
    foreach ($p in $candidates) {
        if ($p -and [System.IO.File]::Exists($p)) { return $p }
    }
    return $null
}

function Start-WtInDir([string]$dirPath, [string]$wtMode) {
    $wt = Get-Command 'wt.exe' -CommandType Application -ErrorAction SilentlyContinue
    if ($null -eq $wt) { return $false }
    $wtDir = $dirPath
    if ($wtDir.Length -gt 3) {
        $wtDir = $wtDir.TrimEnd('\')
    } elseif ($wtDir.EndsWith('\')) {
        $wtDir = $wtDir + '\'
    }
    # Escape semicolons because wt.exe parses ';' as a subcommand delimiter even inside quotes.
    $wtDirEscaped = $wtDir.Replace(';', '\;')
    $argStr = if ($wtMode -eq 'new_tab') { '-w 0 nt -d "' + $wtDirEscaped + '"' } else { '-d "' + $wtDirEscaped + '"' }
    $rc = [WinExplorerNative]::ShellExecuteW([IntPtr]::Zero, 'open', $wt.Source, $argStr, $dirPath, [WinExplorerNative]::SW_SHOWNORMAL).ToInt64()
    return ($rc -gt 32)
}

function Start-LiteralProcess([string]$filePath, [string]$workDir) {
    $rc = [WinExplorerNative]::ShellExecuteW(
        [IntPtr]::Zero,
        'open',
        $filePath,
        $null,
        $workDir,
        [WinExplorerNative]::SW_SHOWNORMAL
    ).ToInt64()
    return ($rc -gt 32)
}

function Start-PwshInDir([string]$dirPath) {
    $pwsh = Get-Command 'pwsh.exe' -CommandType Application -ErrorAction SilentlyContinue
    if ($null -eq $pwsh) { return $false }
    return (Start-LiteralProcess $pwsh.Source $dirPath)
}

function Format-GitBashCdArg([string]$dirPath) {
    $gbDir = $dirPath.TrimEnd('\')
    if ($gbDir.EndsWith(':')) {
        $gbDir = $gbDir + '\\'
    }
    return '--cd="' + $gbDir + '"'
}

function Start-GitBashInDir([string]$dirPath) {
    $gb = Find-GitBashExe
    if (-not $gb) { return $false }
    $argStr = Format-GitBashCdArg $dirPath
    $rc = [WinExplorerNative]::ShellExecuteW([IntPtr]::Zero, 'open', $gb, $argStr, $dirPath, [WinExplorerNative]::SW_SHOWNORMAL).ToInt64()
    return ($rc -gt 32)
}

function New-ImageThumbnailDataUrl([string]$filePath, [int]$maxDim) {
    if ($maxDim -lt 48) { $maxDim = 48 }
    if ($maxDim -gt 1920) { $maxDim = 1920 }
    $fs = [System.IO.File]::Open($filePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    $src = $null
    $bmp = $null
    $g = $null
    $ms = $null
    try {
        $src = [System.Drawing.Image]::FromStream($fs, $false, $false)
        $origW = [int]$src.Width
        $origH = [int]$src.Height
        if ($origW -le 0 -or $origH -le 0) { throw 'Invalid image dimensions' }
        $scale = 1.0
        $longest = [Math]::Max($origW, $origH)
        if ($longest -gt $maxDim) {
            $scale = [double]$maxDim / [double]$longest
        }
        $tw = [Math]::Max(1, [int][Math]::Round($origW * $scale))
        $th = [Math]::Max(1, [int][Math]::Round($origH * $scale))

        $ext = [System.IO.Path]::GetExtension($filePath).ToLowerInvariant()
        $usePng = ($ext -eq '.png' -or $ext -eq '.ico') -and ($tw * $th -le 131072)
        $pixFmt = if ($usePng) { [System.Drawing.Imaging.PixelFormat]::Format32bppArgb } else { [System.Drawing.Imaging.PixelFormat]::Format24bppRgb }
        $bmp = New-Object System.Drawing.Bitmap($tw, $th, $pixFmt)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
        $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        if (-not $usePng) {
            $g.Clear([System.Drawing.Color]::White)
        }
        $g.DrawImage($src, 0, 0, $tw, $th)
        $ms = New-Object System.IO.MemoryStream
        $mime = 'image/png'
        if ($usePng) {
            $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        } else {
            $jpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
            if ($null -ne $jpegCodec) {
                $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
                $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [int64]84)
                $bmp.Save($ms, $jpegCodec, $encParams)
                $encParams.Dispose()
                $mime = 'image/jpeg'
            } else {
                $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
            }
        }
        $b64 = [System.Convert]::ToBase64String($ms.ToArray())
        return @{
            dataUrl = ('data:' + $mime + ';base64,' + $b64)
            width = $tw
            height = $th
            origWidth = $origW
            origHeight = $origH
        }
    } finally {
        if ($null -ne $ms) { $ms.Dispose() }
        if ($null -ne $g) { $g.Dispose() }
        if ($null -ne $bmp) { $bmp.Dispose() }
        if ($null -ne $src) { $src.Dispose() }
        if ($null -ne $fs) { $fs.Dispose() }
    }
}

function Format-RecycleFailureMessage([string]$reason, [string]$itemPath, [int]$movedCount) {
    $movedPrefix = if ($movedCount -gt 0) { "already moved $movedCount, " } else { '' }
    return "Failed to move to Recycle Bin ($movedPrefix$reason): $itemPath"
}

function Get-ReqPathList($req, [string]$target, [string]$actionName) {
    $rawList = New-Object 'System.Collections.Generic.List[string]'
    if ($null -ne $req.paths) {
        foreach ($p in @($req.paths)) {
            if ($null -ne $p -and -not [string]::IsNullOrWhiteSpace([string]$p)) {
                $rawList.Add([string]$p)
            }
        }
    }
    if ($rawList.Count -eq 0 -and -not [string]::IsNullOrWhiteSpace($target)) {
        $rawList.Add($target)
    }
    if ($rawList.Count -eq 0) {
        throw "No paths provided for $actionName"
    }
    return ,$rawList.ToArray()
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
                    $volLabel = if ($parts.Length -ge 3) { $parts[2] } else { '' }
                    $drives += @{
                        letter = $parts[0]
                        path = ($parts[0] + ':\')
                        driveType = $parts[1]
                        label = $volLabel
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
                Focus-ExplorerFolderWithRetry $parentDir | Out-Null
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
            $termApp = if ($null -ne $req.terminalApp -and -not [string]::IsNullOrWhiteSpace([string]$req.terminalApp)) { ([string]$req.terminalApp).ToLowerInvariant() } else { 'auto' }
            $wtMode = if ($null -ne $req.wtMode -and ([string]$req.wtMode) -eq 'new_window') { 'new_window' } else { 'new_tab' }
            [WinExplorerNative]::AllowSetForegroundWindow([WinExplorerNative]::ASFW_ANY) | Out-Null

            if ($termApp -eq 'gitbash' -and (Start-GitBashInDir $full)) {
                Write-B64Response @{ id = $reqId; ok = $true; action = 'open_terminal'; engine = 'gitbash' }
                continue
            }
            if ($termApp -eq 'pwsh' -and (Start-PwshInDir $full)) {
                Write-B64Response @{ id = $reqId; ok = $true; action = 'open_terminal'; engine = 'pwsh' }
                continue
            }
            if ($termApp -eq 'powershell') {
                if (-not (Start-LiteralProcess 'powershell.exe' $full)) {
                    throw "Failed to start Windows PowerShell in: $full"
                }
                Write-B64Response @{ id = $reqId; ok = $true; action = 'open_terminal'; engine = 'powershell' }
                continue
            }
            if (($termApp -eq 'auto' -or $termApp -eq 'wt' -or $termApp -eq 'gitbash') -and (Start-WtInDir $full $wtMode)) {
                Write-B64Response @{ id = $reqId; ok = $true; action = 'open_terminal'; engine = 'wt'; wtMode = $wtMode }
                continue
            }
            if ($termApp -ne 'pwsh' -and (Start-PwshInDir $full)) {
                Write-B64Response @{ id = $reqId; ok = $true; action = 'open_terminal'; engine = 'pwsh' }
                continue
            }
            if (-not (Start-LiteralProcess 'powershell.exe' $full)) {
                throw "Failed to start terminal in: $full"
            }
            Write-B64Response @{ id = $reqId; ok = $true; action = 'open_terminal'; engine = 'powershell' }
            continue
        }

        if ($action -eq 'make_image_thumb') {
            $full = [System.IO.Path]::GetFullPath($target)
            if (-not [System.IO.File]::Exists($full)) {
                throw "Image file does not exist: $full"
            }
            $maxDim = if ($null -ne $req.maxDim) { [int]$req.maxDim } else { 256 }
            $thumb = New-ImageThumbnailDataUrl $full $maxDim
            Write-B64Response @{
                id = $reqId
                ok = $true
                action = 'make_image_thumb'
                dataUrl = $thumb.dataUrl
                width = $thumb.width
                height = $thumb.height
                origWidth = $thumb.origWidth
                origHeight = $thumb.origHeight
            }
            continue
        }

        if ($action -eq 'recycle_items') {
            $rawList = Get-ReqPathList $req $target 'recycle_items'
            $validated = New-Object 'System.Collections.Generic.List[string]'
            foreach ($itemPath in $rawList) {
                $trimmed = $itemPath.Trim()
                if ($trimmed.StartsWith('\\') -or $trimmed.StartsWith('//')) {
                    throw "Refusing to recycle network path: $trimmed"
                }
                $full = [System.IO.Path]::GetFullPath($trimmed)
                $root = [System.IO.Path]::GetPathRoot($full)
                if ($full.TrimEnd('\').Equals($root.TrimEnd('\'), [System.StringComparison]::OrdinalIgnoreCase)) {
                    throw "Refusing to recycle root directory: $full"
                }
                $driveType = [WinExplorerNative]::GetDriveTypeW($root)
                if ($driveType -eq [WinExplorerNative]::DRIVE_REMOTE) {
                    throw "Refusing to recycle network drive path: $full"
                }
                if ($driveType -ne [WinExplorerNative]::DRIVE_FIXED) {
                    throw "Refusing to recycle non-fixed drive path (driveType=$driveType): $full"
                }
                $validated.Add($full)
            }
            $moved = New-Object 'System.Collections.Generic.List[string]'
            $skipped = 0
            foreach ($full in $validated) {
                if (-not ([System.IO.File]::Exists($full) -or [System.IO.Directory]::Exists($full))) {
                    $skipped++
                    continue
                }
                $aborted = $false
                $hr = [WinExplorerNative]::RecycleItem($full, [ref]$aborted)
                if ($hr -lt 0 -or $aborted) {
                    $reason = ("HRESULT 0x{0:X8}, aborted={1}" -f ($hr -band 0xFFFFFFFF), $aborted)
                    throw (Format-RecycleFailureMessage $reason $full $moved.Count)
                }
                if ([System.IO.File]::Exists($full) -or [System.IO.Directory]::Exists($full)) {
                    throw (Format-RecycleFailureMessage 'item still exists' $full $moved.Count)
                }
                $moved.Add($full)
            }
            Write-B64Response @{
                id = $reqId
                ok = $true
                action = 'recycle_items'
                count = $moved.Count
                paths = @($moved)
                skipped = $skipped
            }
            continue
        }

        if ($action -eq 'copy_file') {
            $rawList = Get-ReqPathList $req $target 'copy_file'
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
                truncated = $false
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
                $maxDropFiles = 100
                $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
                $out = New-Object 'System.Collections.Generic.List[string]'
                $truncated = $false
                foreach ($item in $snapshot.paths) {
                    if ([string]::IsNullOrWhiteSpace([string]$item)) { continue }
                    try {
                        if (-not [System.IO.Path]::IsPathRooted([string]$item)) { continue }
                        $full = [System.IO.Path]::GetFullPath([string]$item)
                    } catch { continue }
                    if ($seen.Add($full)) {
                        if ($out.Count -ge $maxDropFiles) {
                            $truncated = $true
                            break
                        }
                        $out.Add($full)
                    }
                }
                $result.kind = 'files'
                $result.paths = $out.ToArray()
                $result.truncated = $truncated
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

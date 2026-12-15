# Persistent STA helper for Win32 Shell reveal/open/clipboard/terminal/drive operations.
# Pure ASCII source so Windows PowerShell 5.1 parses it identically under any locale.
# Protocol: one Base64(UTF-8 JSON) request per stdin line -> one Base64(UTF-8 JSON) response per stdout line.

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$code = @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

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
    private const uint SIGDN_FILESYSPATH = 0x80058000u;
    public bool PermanentDeleteBlocked { get; private set; }
    public string FirstFailedPath { get; private set; }
    public int FirstErrorHr { get; private set; }

    private static string TryGetShellItemPath(IntPtr psiItem) {
        if (psiItem == IntPtr.Zero) return null;
        object comObj = null;
        try {
            comObj = Marshal.GetObjectForIUnknown(psiItem);
            IShellItem shellItem = comObj as IShellItem;
            if (shellItem == null) return null;
            string name;
            int hr = shellItem.GetDisplayName(SIGDN_FILESYSPATH, out name);
            if (hr >= 0 && !string.IsNullOrWhiteSpace(name)) {
                return name;
            }
            return null;
        } catch {
            return null;
        } finally {
            if (comObj != null && Marshal.IsComObject(comObj)) {
                try { Marshal.ReleaseComObject(comObj); } catch {}
            }
        }
    }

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
            if (FirstFailedPath == null) {
                FirstFailedPath = TryGetShellItemPath(psiItem);
            }
            return COPYENGINE_E_USER_CANCELLED;
        }
        return 0;
    }
    public int PostDeleteItem(uint dwFlags, IntPtr psiItem, int hrDelete, IntPtr psiNewlyCreated) {
        if (hrDelete < 0) {
            if (FirstErrorHr == 0) {
                FirstErrorHr = hrDelete;
            }
            if (FirstFailedPath == null) {
                FirstFailedPath = TryGetShellItemPath(psiItem);
            }
        }
        return 0;
    }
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

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern uint GetFileAttributesW(string lpFileName);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern uint GetShortPathNameW(
        string lpszLongPath,
        StringBuilder lpszShortPath,
        uint cchBuffer
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetThreadErrorMode(uint dwNewMode, out uint lpOldMode);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern SafeFileHandle CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        IntPtr lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile
    );

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool OpenClipboard(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool CloseClipboard();

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool EmptyClipboard();

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr GetClipboardData(uint uFormat);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr GlobalLock(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GlobalUnlock(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr GlobalFree(IntPtr hMem);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern uint DragQueryFileW(IntPtr hDrop, uint iFile, StringBuilder lpszFile, uint cch);

    public const int ASFW_ANY = -1;
    public const int SW_SHOWNORMAL = 1;
    public const int SW_RESTORE = 9;
    private const uint CF_HDROP = 15;
    private const uint GMEM_MOVEABLE = 0x0002;
    private const uint GMEM_ZEROINIT = 0x0040;

    public const uint DRIVE_REMOVABLE = 2;
    public const uint DRIVE_FIXED = 3;
    public const uint DRIVE_REMOTE = 4;
    public const uint DRIVE_RAMDISK = 6;

    public const uint INVALID_FILE_ATTRIBUTES = 0xFFFFFFFF;
    public const uint FILE_ATTRIBUTE_DIRECTORY = 0x10;
    public const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;
    public const uint FILE_ATTRIBUTE_OFFLINE = 0x00001000;
    public const uint FILE_ATTRIBUTE_RECALL_ON_OPEN = 0x00040000;
    public const uint FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS = 0x00400000;
    private const uint GENERIC_READ = 0x80000000;
    private const uint FILE_SHARE_READ_WRITE_DELETE = 0x00000007;
    private const uint OPEN_EXISTING = 3;
    private const uint FILE_ATTRIBUTE_NORMAL = 0x80;
    public const uint SEM_FAILCRITICALERRORS = 0x0001;
    public const uint SEM_NOOPENFILEERRORBOX = 0x8000;
    private const uint SYNCHRONIZE = 0x00100000;
    private const uint INFINITE = 0xFFFFFFFF;
    private const uint WAIT_OBJECT_0 = 0x00000000;

    public static bool SuppressCriticalErrorDialogs() {
        uint oldMode;
        return SetThreadErrorMode(SEM_FAILCRITICALERRORS | SEM_NOOPENFILEERRORBOX, out oldMode);
    }

    public static void StartParentWatchdog(int parentPid) {
        if (parentPid <= 0) return;
        int curPid = Process.GetCurrentProcess().Id;
        if (parentPid == curPid) return;
        Thread watchdog = new Thread(() => {
            IntPtr hParent = OpenProcess(SYNCHRONIZE, false, parentPid);
            if (hParent != IntPtr.Zero) {
                try {
                    if (WaitForSingleObject(hParent, INFINITE) == WAIT_OBJECT_0) {
                        Environment.Exit(0);
                    }
                } finally {
                    CloseHandle(hParent);
                }
                return;
            }
            int err = Marshal.GetLastWin32Error();
            // ERROR_ACCESS_DENIED (5): parent exists at higher privilege; do not false-exit.
            if (err == 5) return;
            try {
                using (Process p = Process.GetProcessById(parentPid)) {
                    if (p.HasExited) {
                        Environment.Exit(0);
                    }
                }
            } catch (ArgumentException) {
                Environment.Exit(0);
            } catch {
                // Ignore permission or transient lookup errors to avoid false-exit.
            }
        });
        watchdog.IsBackground = true;
        watchdog.Start();
    }

    public static bool IsExtendedDeviceOnlyPath(string rawPath) {
        if (string.IsNullOrWhiteSpace(rawPath)) return false;
        string s = rawPath.Trim().Replace('/', '\\');
        if (!s.StartsWith("\\\\?\\")) return false;
        if (s.StartsWith("\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase)) return false;
        if (s.Length >= 6 && char.IsLetter(s[4]) && s[5] == ':') return false;
        return true;
    }

    public static bool IsNetworkLikePath(string rawPath) {
        if (string.IsNullOrWhiteSpace(rawPath)) return false;
        string s = rawPath.Trim().Replace('/', '\\');
        if (s.StartsWith("\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase)) return true;
        if (s.StartsWith("\\\\?\\")) return false;
        return s.StartsWith("\\\\");
    }

    private static string NormalizeLexicalLongPath(string path) {
        string root = "";
        string rest = "";
        if (path.Length >= 2 && char.IsLetter(path[0]) && path[1] == ':') {
            root = char.ToUpperInvariant(path[0]) + ":\\";
            rest = path.Length > 2 ? path.Substring(2).TrimStart('\\') : "";
        } else if (path.StartsWith("\\\\") && !path.StartsWith("\\\\?\\")) {
            string trimmed = path.Substring(2).TrimStart('\\');
            string[] head = trimmed.Split(new char[] { '\\' }, StringSplitOptions.RemoveEmptyEntries);
            if (head.Length < 2) return path;
            root = "\\\\" + head[0] + "\\" + head[1];
            if (head.Length > 2) {
                rest = string.Join("\\", head, 2, head.Length - 2);
            }
        } else {
            return path;
        }
        string[] rawSegs = rest.Split(new char[] { '\\' }, StringSplitOptions.RemoveEmptyEntries);
        List<string> stack = new List<string>();
        for (int i = 0; i < rawSegs.Length; i++) {
            string seg = rawSegs[i];
            if (seg == ".") continue;
            if (seg == "..") {
                if (stack.Count > 0) stack.RemoveAt(stack.Count - 1);
                continue;
            }
            stack.Add(seg);
        }
        if (stack.Count == 0) return root;
        string joined = string.Join("\\", stack.ToArray());
        return root.EndsWith("\\") ? (root + joined) : (root + "\\" + joined);
    }

    private static string StripExtendedPrefix(string path) {
        if (string.IsNullOrEmpty(path)) return "";
        if (path.StartsWith("\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase)) {
            return "\\\\" + path.Substring(8).TrimStart('\\');
        }
        if (path.Length >= 6 && path.StartsWith("\\\\?\\", StringComparison.OrdinalIgnoreCase) && char.IsLetter(path[4]) && path[5] == ':') {
            string stripped = path.Substring(4);
            return stripped.Length == 2 ? stripped + "\\" : stripped;
        }
        return path;
    }

    private static string TryToShortPath(string path) {
        string extPath = ToExtendedPath(path);
        if (string.IsNullOrEmpty(extPath)) return path;
        uint needed = GetShortPathNameW(extPath, null, 0);
        if (needed == 0 || needed > 32768) return path;
        StringBuilder sb = new StringBuilder((int)needed + 1);
        uint written = GetShortPathNameW(extPath, sb, (uint)sb.Capacity);
        if (written == 0 || written >= sb.Capacity) return path;
        string candidate = StripExtendedPrefix(sb.ToString());
        if (candidate.Length >= 2 && char.IsLetter(candidate[0]) && candidate[1] == ':') {
            candidate = char.ToUpperInvariant(candidate[0]) + candidate.Substring(1);
        }
        if (candidate.Length > 3 && candidate.EndsWith("\\") && !IsExtendedDeviceOnlyPath(candidate)) {
            candidate = candidate.TrimEnd('\\');
        }
        return (candidate.Length > 0 && candidate.Length < 260) ? candidate : path;
    }

    public static string ToShellPath(string rawPath) {
        if (string.IsNullOrWhiteSpace(rawPath)) return "";
        string s = StripExtendedPrefix(rawPath.Trim().Replace('/', '\\'));
        if (!IsExtendedDeviceOnlyPath(s)) {
            try {
                s = Path.GetFullPath(s);
            } catch (PathTooLongException) {
                s = NormalizeLexicalLongPath(s);
            }
        }
        if (s.Length >= 2 && char.IsLetter(s[0]) && s[1] == ':') {
            s = char.ToUpperInvariant(s[0]) + s.Substring(1);
        }
        if (s.Length > 3 && s.EndsWith("\\") && !IsExtendedDeviceOnlyPath(s)) {
            s = s.TrimEnd('\\');
        }
        if (s.Length >= 260 && !IsExtendedDeviceOnlyPath(s) && !IsNetworkLikePath(s)) {
            s = TryToShortPath(s);
        }
        return s;
    }

    public static string ToExtendedPath(string rawPath) {
        if (string.IsNullOrWhiteSpace(rawPath)) return "";
        string s = rawPath.Trim().Replace('/', '\\');
        if (s.StartsWith("\\\\?\\") || s.StartsWith("\\\\.\\")) return s;
        if (s.StartsWith("\\\\")) return "\\\\?\\UNC\\" + s.Substring(2);
        if (s.Length >= 2 && char.IsLetter(s[0]) && s[1] == ':') return "\\\\?\\" + s;
        return s;
    }

    public static string GetPathRootSafe(string path) {
        if (string.IsNullOrWhiteSpace(path)) return "";
        string s = path.Trim().Replace('/', '\\');
        if (s.Length >= 2 && char.IsLetter(s[0]) && s[1] == ':') {
            return char.ToUpperInvariant(s[0]) + ":\\";
        }
        if (s.StartsWith("\\\\") && !s.StartsWith("\\\\?\\")) {
            string[] parts = s.Substring(2).Split(new char[] { '\\' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length >= 2) return "\\\\" + parts[0] + "\\" + parts[1];
            return "";
        }
        try {
            return Path.GetPathRoot(s) ?? "";
        } catch {
            return "";
        }
    }

    public static string GetDirectoryNameSafe(string path) {
        if (string.IsNullOrWhiteSpace(path)) return "";
        try {
            return Path.GetDirectoryName(path) ?? "";
        } catch (PathTooLongException) {
            string s = path.Trim().Replace('/', '\\');
            string root = GetPathRootSafe(s);
            if (string.IsNullOrEmpty(root)) return "";
            string trimmed = s.Length > root.Length ? s.TrimEnd('\\') : s;
            if (trimmed.TrimEnd('\\').Equals(root.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase)) {
                return "";
            }
            int idx = trimmed.LastIndexOf('\\');
            if (idx < 0) return "";
            if (idx <= root.Length - 1) return root;
            string parent = trimmed.Substring(0, idx);
            if (parent.Length == 2 && char.IsLetter(parent[0]) && parent[1] == ':') return parent + "\\";
            return parent;
        }
    }

    public static bool IsPathRootedSafe(string path) {
        if (string.IsNullOrWhiteSpace(path)) return false;
        string s = path.Trim().Replace('/', '\\');
        if (s.StartsWith("\\\\")) return true;
        if (s.Length >= 2 && char.IsLetter(s[0]) && s[1] == ':') return true;
        try {
            return Path.IsPathRooted(s);
        } catch {
            return false;
        }
    }

    private static uint GetAttributesSafe(string path) {
        if (string.IsNullOrWhiteSpace(path)) return INVALID_FILE_ATTRIBUTES;
        string extPath = ToExtendedPath(path);
        uint attr = GetFileAttributesW(extPath);
        if (attr == INVALID_FILE_ATTRIBUTES && !string.Equals(extPath, path, StringComparison.Ordinal)) {
            attr = GetFileAttributesW(path);
        }
        return attr;
    }

    public static bool PathExists(string path) {
        return GetAttributesSafe(path) != INVALID_FILE_ATTRIBUTES;
    }

    public static bool FileExists(string path) {
        uint attr = GetAttributesSafe(path);
        return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY) == 0;
    }

    public static bool DirectoryExists(string path) {
        uint attr = GetAttributesSafe(path);
        return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY) != 0;
    }

    public static bool IsCloudPlaceholderAttributes(uint attr) {
        if (attr == INVALID_FILE_ATTRIBUTES) return false;
        if ((attr & (FILE_ATTRIBUTE_RECALL_ON_OPEN | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)) != 0) {
            return true;
        }
        return (attr & FILE_ATTRIBUTE_OFFLINE) != 0 && (attr & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
    }

    public static bool IsCloudPlaceholder(string path) {
        return IsCloudPlaceholderAttributes(GetAttributesSafe(path));
    }

    public static FileStream OpenFileRead(string path) {
        if (IsCloudPlaceholder(path)) {
            throw new IOException("CLOUD_PLACEHOLDER: \u8be5\u6587\u4ef6\u4e3a OneDrive \u4ec5\u8054\u673a\u5360\u4f4d\u6587\u4ef6\uff0c\u672a\u4e0b\u8f7d\u5230\u672c\u5730");
        }
        try {
            return File.Open(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        } catch (PathTooLongException) {
            // Fall through to Win32 CreateFileW with \\?\ prefix.
        } catch (DirectoryNotFoundException) {
            // Fall through to Win32 CreateFileW with \\?\ prefix.
        } catch (NotSupportedException) {
            // Fall through to Win32 CreateFileW with \\?\ prefix.
        }
        SafeFileHandle handle = CreateFileW(
            ToExtendedPath(path),
            GENERIC_READ,
            FILE_SHARE_READ_WRITE_DELETE,
            IntPtr.Zero,
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            IntPtr.Zero
        );
        if (handle == null || handle.IsInvalid) {
            int err = Marshal.GetLastWin32Error();
            if (handle != null) handle.Dispose();
            throw new Win32Exception(err);
        }
        return new FileStream(handle, FileAccess.Read);
    }

    private static void OpenClipboardWithRetry(int maxAttempts, int delayMs) {
        int lastErr = 0;
        for (int i = 0; i < maxAttempts; i++) {
            if (OpenClipboard(IntPtr.Zero)) return;
            lastErr = Marshal.GetLastWin32Error();
            if (i + 1 < maxAttempts) {
                System.Threading.Thread.Sleep(delayMs);
            }
        }
        int code = lastErr != 0 ? lastErr : 5;
        string detail = new Win32Exception(code).Message;
        throw new InvalidOperationException("Clipboard is busy (locked by another application): " + detail);
    }

    public static void EnsureClipboardAccessible() {
        OpenClipboardWithRetry(8, 65);
        CloseClipboard();
    }

    public static void ClearClipboard() {
        OpenClipboardWithRetry(8, 80);
        try {
            if (!EmptyClipboard()) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
        } finally {
            CloseClipboard();
        }
    }

    public static void WriteClipboardDropFiles(string[] paths) {
        if (paths == null || paths.Length == 0) {
            throw new ArgumentException("No paths provided.");
        }
        int totalChars = 1;
        for (int i = 0; i < paths.Length; i++) {
            string p = paths[i];
            if (string.IsNullOrEmpty(p)) continue;
            totalChars += p.Length + 1;
        }
        if (totalChars <= 1) {
            throw new ArgumentException("No paths provided.");
        }
        const int dropFilesHeaderBytes = 20;
        int totalBytes = dropFilesHeaderBytes + totalChars * 2;
        byte[] payload = new byte[totalBytes];
        BitConverter.GetBytes(dropFilesHeaderBytes).CopyTo(payload, 0);
        BitConverter.GetBytes(1).CopyTo(payload, 16);
        int offset = dropFilesHeaderBytes;
        for (int i = 0; i < paths.Length; i++) {
            string p = paths[i];
            if (string.IsNullOrEmpty(p)) continue;
            offset += Encoding.Unicode.GetBytes(p, 0, p.Length, payload, offset);
            offset += 2;
        }

        IntPtr hGlobal = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, (UIntPtr)totalBytes);
        if (hGlobal == IntPtr.Zero) {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        bool ownsHGlobal = true;
        try {
            IntPtr ptr = GlobalLock(hGlobal);
            if (ptr == IntPtr.Zero) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            try {
                Marshal.Copy(payload, 0, ptr, totalBytes);
            } finally {
                GlobalUnlock(hGlobal);
            }

            OpenClipboardWithRetry(8, 80);
            try {
                if (!EmptyClipboard()) {
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                }
                if (SetClipboardData(CF_HDROP, hGlobal) == IntPtr.Zero) {
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                }
                ownsHGlobal = false;
            } finally {
                CloseClipboard();
            }
        } finally {
            if (ownsHGlobal) {
                GlobalFree(hGlobal);
            }
        }
    }

    public static string[] ReadClipboardDropFiles() {
        OpenClipboardWithRetry(6, 55);
        try {
            IntPtr hDrop = GetClipboardData(CF_HDROP);
            if (hDrop == IntPtr.Zero) return null;
            uint count = DragQueryFileW(hDrop, 0xFFFFFFFF, null, 0);
            List<string> list = new List<string>((int)Math.Min(count, 256u));
            for (uint i = 0; i < count; i++) {
                uint len = DragQueryFileW(hDrop, i, null, 0);
                if (len == 0) continue;
                StringBuilder sb = new StringBuilder((int)len + 1);
                if (DragQueryFileW(hDrop, i, sb, len + 1) > 0) {
                    list.Add(sb.ToString());
                }
            }
            return list.ToArray();
        } finally {
            CloseClipboard();
        }
    }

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
        string shellPath = ToShellPath(path);
        string shellWorkDir = string.IsNullOrWhiteSpace(workDir) ? null : ToShellPath(workDir);
        AllowSetForegroundWindow(ASFW_ANY);
        long rc = ShellExecuteW(IntPtr.Zero, null, shellPath, null, shellWorkDir, SW_SHOWNORMAL).ToInt64();
        if (rc > 32) {
            mode = "shell_open";
            return rc;
        }
        // SE_ERR_NOASSOC (31) or SE_ERR_ASSOCINCOMPLETE (27): open Windows "Open With" dialog.
        if (rc == 31 || rc == 27) {
            AllowSetForegroundWindow(ASFW_ANY);
            long rcAs = ShellExecuteW(IntPtr.Zero, "openas", shellPath, null, shellWorkDir, SW_SHOWNORMAL).ToInt64();
            if (rcAs > 32) {
                mode = "openas";
                return rcAs;
            }
            AllowSetForegroundWindow(ASFW_ANY);
            long rcDll = ShellExecuteW(IntPtr.Zero, "open", "rundll32.exe", "shell32.dll,OpenAs_RunDLL " + shellPath, shellWorkDir, SW_SHOWNORMAL).ToInt64();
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
        string shellPath = ToShellPath(path);
        IntPtr pidl = ILCreateFromPathW(shellPath);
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

    public static string ValidateRecyclablePath(string path) {
        if (string.IsNullOrWhiteSpace(path)) {
            throw new ArgumentException("Refusing to recycle empty path.");
        }
        string trimmed = path.Trim();
        if (IsNetworkLikePath(trimmed)) {
            throw new NotSupportedException("Refusing to recycle network path: " + trimmed);
        }
        if (IsExtendedDeviceOnlyPath(trimmed)) {
            throw new NotSupportedException("Refusing to recycle non-fixed drive path (unsupported device path): " + trimmed);
        }
        string shellPath = ToShellPath(trimmed);
        if (string.IsNullOrWhiteSpace(shellPath)) {
            throw new NotSupportedException("Refusing to recycle non-fixed drive path (invalid path): " + trimmed);
        }
        if (shellPath.StartsWith("\\\\") || IsNetworkLikePath(shellPath)) {
            throw new NotSupportedException("Refusing to recycle network path: " + trimmed);
        }
        string root = GetPathRootSafe(shellPath);
        if (string.IsNullOrEmpty(root)) {
            throw new NotSupportedException("Refusing to recycle non-fixed drive path (missing root): " + shellPath);
        }
        if (shellPath.TrimEnd('\\').Equals(root.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase)) {
            throw new NotSupportedException("Refusing to recycle root directory: " + shellPath);
        }
        if (GetDriveTypeW(root) != DRIVE_FIXED) {
            uint driveType = GetDriveTypeW(root);
            if (driveType == DRIVE_REMOTE) {
                throw new NotSupportedException("Refusing to recycle network drive path: " + shellPath);
            }
            throw new NotSupportedException("Refusing to recycle non-fixed drive path (driveType=" + driveType + "): " + shellPath);
        }
        return shellPath;
    }

    public static int RecycleItem(string path, out bool aborted) {
        aborted = false;
        string shellPath;
        try {
            shellPath = ValidateRecyclablePath(path);
        } catch (ArgumentException) {
            return unchecked((int)0x80070057);
        } catch (NotSupportedException) {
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
            hr = SHCreateItemFromParsingName(shellPath, IntPtr.Zero, ref iid, out item);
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

    public static int RecycleItems(string[] paths, out string[] moved, out string failedPath, out bool aborted) {
        moved = new string[0];
        failedPath = null;
        aborted = false;
        if (paths == null || paths.Length == 0) {
            return 0;
        }
        List<string> validatedPaths = new List<string>(paths.Length);
        for (int i = 0; i < paths.Length; i++) {
            string p = paths[i];
            try {
                validatedPaths.Add(ValidateRecyclablePath(p));
            } catch (ArgumentException) {
                failedPath = p;
                return unchecked((int)0x80070057);
            } catch (NotSupportedException) {
                failedPath = p;
                return unchecked((int)0x80070032);
            }
        }
        Type fileOpType = Type.GetTypeFromCLSID(CLSID_FileOperation, true);
        IFileOperation fileOp = null;
        List<IShellItem> items = new List<IShellItem>(validatedPaths.Count);
        RecycleOnlyProgressSink sink = new RecycleOnlyProgressSink();
        uint adviseCookie = 0;
        bool advised = false;
        try {
            fileOp = (IFileOperation)Activator.CreateInstance(fileOpType);
            uint flags = FOF_SILENT | FOF_NOCONFIRMATION | FOF_ALLOWUNDO | FOF_NOERRORUI | FOFX_RECYCLEONDELETE | FOFX_EARLYFAILURE;
            int hr = fileOp.SetOperationFlags(flags);
            if (hr < 0) {
                failedPath = validatedPaths[0];
                return hr;
            }
            hr = fileOp.Advise(sink, out adviseCookie);
            if (hr < 0) {
                failedPath = validatedPaths[0];
                return hr;
            }
            advised = true;
            for (int i = 0; i < validatedPaths.Count; i++) {
                string shellPath = validatedPaths[i];
                IShellItem item = null;
                Guid iid = IID_IShellItem;
                hr = SHCreateItemFromParsingName(shellPath, IntPtr.Zero, ref iid, out item);
                if (hr < 0 || item == null) {
                    if (item != null && Marshal.IsComObject(item)) {
                        try { Marshal.FinalReleaseComObject(item); } catch {}
                    }
                    failedPath = shellPath;
                    return hr < 0 ? hr : unchecked((int)0x80070002);
                }
                items.Add(item);
                hr = fileOp.DeleteItem(item, IntPtr.Zero);
                if (hr < 0) {
                    failedPath = shellPath;
                    return hr;
                }
            }
            hr = fileOp.PerformOperations();
            bool anyAborted = false;
            fileOp.GetAnyOperationsAborted(out anyAborted);
            aborted = anyAborted || sink.PermanentDeleteBlocked;
            List<string> movedList = new List<string>(validatedPaths.Count);
            string firstStillExists = null;
            for (int i = 0; i < validatedPaths.Count; i++) {
                string p = validatedPaths[i];
                if (!PathExists(p)) {
                    movedList.Add(p);
                } else if (firstStillExists == null) {
                    firstStillExists = p;
                }
            }
            moved = movedList.ToArray();
            if (sink.PermanentDeleteBlocked && hr >= 0) {
                hr = RecycleOnlyProgressSink.COPYENGINE_E_USER_CANCELLED;
            } else if (hr >= 0 && sink.FirstErrorHr < 0) {
                hr = sink.FirstErrorHr;
            }
            failedPath = sink.FirstFailedPath ?? firstStillExists ?? (hr < 0 || aborted ? validatedPaths[0] : null);
            return hr;
        } finally {
            if (advised && fileOp != null) {
                try { fileOp.Unadvise(adviseCookie); } catch {}
            }
            for (int i = 0; i < items.Count; i++) {
                IShellItem it = items[i];
                if (it != null && Marshal.IsComObject(it)) {
                    try { Marshal.FinalReleaseComObject(it); } catch {}
                }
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

$script:NativeCacheDir = $null
$script:NativeDllPath = $null
if (-not [string]::IsNullOrWhiteSpace($env:WIN_EXPLORER_CACHE_DIR)) {
    $cacheDir = [System.IO.Path]::GetFullPath($env:WIN_EXPLORER_CACHE_DIR.Trim())
    $tmpDll = $null
    try {
        $hashInput = "$code|$([Environment]::Version)|$([IntPtr]::Size)"
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try {
            $hashBytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($hashInput))
            $codeHash = ([System.BitConverter]::ToString($hashBytes, 0, 8)).Replace('-', '').ToLowerInvariant()
        } finally {
            $sha.Dispose()
        }
        $dllPath = Join-Path $cacheDir ("WinExplorerNative-$codeHash.dll")
        $script:NativeCacheDir = $cacheDir
        $script:NativeDllPath = $dllPath

        if (Test-Path -LiteralPath $dllPath) {
            try {
                [void][System.Reflection.Assembly]::Load([System.IO.File]::ReadAllBytes($dllPath))
            } catch {
                try {
                    Remove-Item -LiteralPath $dllPath -Force -ErrorAction SilentlyContinue
                } catch {}
            }
        }

        if (-not ('WinExplorerNative' -as [type])) {
            New-Item -ItemType Directory -Path $cacheDir -Force | Out-Null
            $tmpDll = Join-Path $cacheDir ("WinExplorerNative-{0}.{1}.{2}.tmp.dll" -f $codeHash, $PID, ([Guid]::NewGuid().ToString('N').Substring(0, 8)))
            Add-Type -TypeDefinition $code -Language CSharp -OutputAssembly $tmpDll -OutputType Library
            try {
                [System.IO.File]::Move($tmpDll, $dllPath)
            } catch {
                if (Test-Path -LiteralPath $dllPath) {
                    try { Remove-Item -LiteralPath $tmpDll -Force -ErrorAction SilentlyContinue } catch {}
                } else {
                    throw
                }
            }
            [void][System.Reflection.Assembly]::Load([System.IO.File]::ReadAllBytes($dllPath))
        }
    } catch {
        if ($tmpDll) {
            try { Remove-Item -LiteralPath $tmpDll -Force -ErrorAction SilentlyContinue } catch {}
        }
    }
}

if (-not ('WinExplorerNative' -as [type])) {
    Add-Type -TypeDefinition $code -Language CSharp
}

try {
    [void][WinExplorerNative]::SuppressCriticalErrorDialogs()
} catch {
    # Ignore on older environments if SetThreadErrorMode is unavailable.
}

$script:ParentWatchPid = 0
if (
    $env:WIN_EXPLORER_PARENT_PID -and
    [int]::TryParse($env:WIN_EXPLORER_PARENT_PID, [ref]$script:ParentWatchPid) -and
    $script:ParentWatchPid -gt 0 -and
    $script:ParentWatchPid -ne $PID
) {
    [WinExplorerNative]::StartParentWatchdog($script:ParentWatchPid)
}

function Release-ComObj($obj) {
    if ($null -ne $obj -and [System.Runtime.InteropServices.Marshal]::IsComObject($obj)) {
        try {
            [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($obj)
        } catch {
            # Ignore already-released COM RCW
        }
    }
}

function Convert-ToShellPath([string]$p) {
    if ([string]::IsNullOrWhiteSpace($p)) { return '' }
    return [WinExplorerNative]::ToShellPath($p)
}

function Normalize-WinPath([string]$p) {
    if ([string]::IsNullOrWhiteSpace($p)) { return '' }
    try {
        return (Convert-ToShellPath $p).ToLowerInvariant()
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

function Invoke-ShellOpen([string]$filePath, $arguments, [string]$workDir) {
    return [WinExplorerNative]::ShellExecuteW([IntPtr]::Zero, 'open', $filePath, $arguments, $workDir, [WinExplorerNative]::SW_SHOWNORMAL).ToInt64()
}

function Open-ExplorerFolder([string]$folderPath) {
    # Give Explorer the target explicitly; multiple tabs may share the same HWND.
    [WinExplorerNative]::AllowSetForegroundWindow([WinExplorerNative]::ASFW_ANY) | Out-Null
    $rc = Invoke-ShellOpen $folderPath $null $folderPath
    if ($rc -le 32) { throw ("ShellExecuteW failed with code {0}" -f $rc) }
    Focus-ExplorerFolderWithRetry $folderPath | Out-Null
}

$MaxClipboardImageBytes = 33554432
$MaxClipboardImagePixels = [int64]67108864

function Read-ClipboardPngBytes($dataObj) {
    if ($null -eq $dataObj) { return $null }
    $maxBytes = $MaxClipboardImageBytes
    $maxPixels = $MaxClipboardImagePixels
    foreach ($fmt in @('PNG', 'image/png')) {
        if (-not $dataObj.GetDataPresent($fmt, $false)) { continue }
        $raw = $dataObj.GetData($fmt, $false)
        if ($null -eq $raw) { continue }
        $bytes = $null
        try {
            if ($raw -is [byte[]]) {
                if ($raw.Length -gt $maxBytes) { throw 'Clipboard image exceeds 32 MB limit' }
                $bytes = $raw
            } elseif ($raw -is [System.IO.MemoryStream]) {
                if ($raw.Length -gt $maxBytes) { throw 'Clipboard image exceeds 32 MB limit' }
                $bytes = $raw.ToArray()
            } elseif ($raw -is [System.IO.Stream]) {
                if ($raw.CanSeek) {
                    if ($raw.Length -gt $maxBytes) { throw 'Clipboard image exceeds 32 MB limit' }
                    $raw.Position = 0
                }
                $ms = New-Object System.IO.MemoryStream
                try {
                    $buf = New-Object byte[] 65536
                    $total = 0
                    while ($true) {
                        $read = $raw.Read($buf, 0, $buf.Length)
                        if ($read -le 0) { break }
                        $total += $read
                        if ($total -gt $maxBytes) { throw 'Clipboard image exceeds 32 MB limit' }
                        $ms.Write($buf, 0, $read)
                    }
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
            if (
                $bytes.Length -ge 24 -and
                $bytes[12] -eq 0x49 -and $bytes[13] -eq 0x48 -and $bytes[14] -eq 0x44 -and $bytes[15] -eq 0x52
            ) {
                $pngW = ([int64]$bytes[16] -shl 24) -bor ([int64]$bytes[17] -shl 16) -bor ([int64]$bytes[18] -shl 8) -bor [int64]$bytes[19]
                $pngH = ([int64]$bytes[20] -shl 24) -bor ([int64]$bytes[21] -shl 16) -bor ([int64]$bytes[22] -shl 8) -bor [int64]$bytes[23]
                if ($pngW -le 0 -or $pngH -le 0 -or ($pngW * $pngH) -gt $maxPixels) {
                    throw ('Clipboard image dimensions exceed safety limit: ' + $pngW + 'x' + $pngH)
                }
            }
            return ,$bytes
        }
    }
    return $null
}

function Read-ClipboardSnapshot([string]$imageDir, [bool]$preferText = $false) {
    [WinExplorerNative]::EnsureClipboardAccessible()
    $dataObj = [System.Windows.Forms.Clipboard]::GetDataObject()
    if ($null -eq $dataObj) { return @{ kind = 'empty' } }
    if ($dataObj.GetDataPresent([System.Windows.Forms.DataFormats]::FileDrop, $true)) {
        $dropPaths = $null
        try {
            $dropPaths = [WinExplorerNative]::ReadClipboardDropFiles()
        } catch {
            $dropPaths = $null
        }
        if ($null -eq $dropPaths) {
            $dropPaths = $dataObj.GetData([System.Windows.Forms.DataFormats]::FileDrop, $true)
        }
        if ($null -ne $dropPaths) {
            return @{ kind = 'files'; paths = $dropPaths }
        }
    }
    if ($preferText -and $dataObj.GetDataPresent([System.Windows.Forms.DataFormats]::UnicodeText, $true)) {
        $prefText = $dataObj.GetData([System.Windows.Forms.DataFormats]::UnicodeText, $true)
        if ($null -ne $prefText -and -not [string]::IsNullOrWhiteSpace([string]$prefText)) {
            return @{ kind = 'text'; text = [string]$prefText }
        }
    }
    if ($imageDir) {
        $pngBytes = Read-ClipboardPngBytes $dataObj
        if ($null -ne $pngBytes -and $pngBytes.Length -gt 0) {
            return @{ kind = 'png_bytes'; bytes = $pngBytes }
        }
        if ($dataObj.GetDataPresent([System.Windows.Forms.DataFormats]::Bitmap, $true)) {
            $img = $dataObj.GetData([System.Windows.Forms.DataFormats]::Bitmap, $true)
            if ($img -is [System.Drawing.Image]) {
                return @{ kind = 'image'; image = $img }
            }
        }
    }
    if ($dataObj.GetDataPresent([System.Windows.Forms.DataFormats]::UnicodeText, $true)) {
        $text = $dataObj.GetData([System.Windows.Forms.DataFormats]::UnicodeText, $true)
        if ($null -ne $text) {
            return @{ kind = 'text'; text = [string]$text }
        }
    }
    return @{ kind = 'empty' }
}

function Get-ClipboardPngHash12([byte[]]$pngBytes) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $hashBytes = $sha.ComputeHash($pngBytes)
        return ([System.BitConverter]::ToString($hashBytes, 0, 6)).Replace('-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function Save-ClipboardPngBytes([string]$imageDir, [byte[]]$pngBytes) {
    [void][System.IO.Directory]::CreateDirectory($imageDir)
    $hash12 = Get-ClipboardPngHash12 $pngBytes
    $outPath = [System.IO.Path]::Combine($imageDir, ('clipboard-' + $hash12 + '.png'))
    if ([System.IO.File]::Exists($outPath)) {
        try {
            [System.IO.File]::SetLastWriteTimeUtc($outPath, [DateTime]::UtcNow)
        } catch {
            # Non-fatal if existing file attributes cannot be updated while read.
        }
        return $outPath
    }
    $tmpPath = [System.IO.Path]::Combine($imageDir, ('.clipboard-' + $hash12 + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 6) + '.tmp'))
    try {
        [System.IO.File]::WriteAllBytes($tmpPath, $pngBytes)
        try {
            [System.IO.File]::Move($tmpPath, $outPath)
        } catch [System.IO.IOException] {
            if ([System.IO.File]::Exists($outPath)) {
                try {
                    [System.IO.File]::SetLastWriteTimeUtc($outPath, [DateTime]::UtcNow)
                } catch {
                    # Non-fatal if existing file attributes cannot be updated.
                }
                return $outPath
            }
            throw
        }
    } finally {
        if ([System.IO.File]::Exists($tmpPath)) {
            try { [System.IO.File]::Delete($tmpPath) } catch {}
        }
    }
    return $outPath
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

function Format-WtArgs([string]$dirPath, [string]$wtMode) {
    $wtDir = $dirPath.TrimEnd('\')
    if ($wtDir.EndsWith(':')) {
        $wtDir = $wtDir + '\\'
    }
    # Escape semicolons because wt.exe parses ';' as a subcommand delimiter even inside quotes.
    $wtDirEscaped = $wtDir.Replace(';', '\;')
    if ($wtMode -eq 'new_tab') {
        return '-w 0 nt -d "' + $wtDirEscaped + '"'
    }
    return '-d "' + $wtDirEscaped + '"'
}

function Start-WtInDir([string]$dirPath, [string]$wtMode) {
    $wt = Get-Command 'wt.exe' -CommandType Application -ErrorAction SilentlyContinue
    if ($null -eq $wt) { return $false }
    $argStr = Format-WtArgs $dirPath $wtMode
    $rc = Invoke-ShellOpen $wt.Source $argStr $dirPath
    return ($rc -gt 32)
}

function Start-LiteralProcess([string]$filePath, [string]$workDir) {
    $rc = Invoke-ShellOpen $filePath $null $workDir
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
    $rc = Invoke-ShellOpen $gb $argStr $dirPath
    return ($rc -gt 32)
}

function Save-JpegBytes([System.Drawing.Image]$image, [int64]$quality = 85) {
    $jpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    if ($null -eq $jpegCodec) { return $null }
    $jpgMs = $null
    $encParams = $null
    try {
        $jpgMs = New-Object System.IO.MemoryStream
        $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
        $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $quality)
        $image.Save($jpgMs, $jpegCodec, $encParams)
        return ,$jpgMs.ToArray()
    } finally {
        if ($null -ne $encParams) { $encParams.Dispose() }
        if ($null -ne $jpgMs) { $jpgMs.Dispose() }
    }
}

function New-ImageThumbnailDataUrl([string]$filePath, [int]$maxDim) {
    if ($maxDim -lt 48) { $maxDim = 48 }
    if ($maxDim -gt 1920) { $maxDim = 1920 }
    $fs = [WinExplorerNative]::OpenFileRead($filePath)
    $src = $null
    $bmp = $null
    $g = $null
    $ms = $null
    try {
        $src = [System.Drawing.Image]::FromStream($fs, $false, $false)
        $origW = [int]$src.Width
        $origH = [int]$src.Height
        if ($origW -le 0 -or $origH -le 0) { throw 'Invalid image dimensions' }
        if (([int64]$origW * [int64]$origH) -gt $MaxClipboardImagePixels) {
            throw ('Image dimensions exceed safety limit: ' + $origW + 'x' + $origH)
        }
        $scale = 1.0
        $longest = [Math]::Max($origW, $origH)
        if ($longest -gt $maxDim) {
            $scale = [double]$maxDim / [double]$longest
        }
        $tw = [Math]::Max(1, [int][Math]::Round($origW * $scale))
        $th = [Math]::Max(1, [int][Math]::Round($origH * $scale))

        $slashIdx = $filePath.LastIndexOfAny([char[]]@('\', '/'))
        $leafName = if ($slashIdx -ge 0) { $filePath.Substring($slashIdx + 1) } else { $filePath }
        $dotIdx = $leafName.LastIndexOf('.')
        $ext = if ($dotIdx -ge 0) { $leafName.Substring($dotIdx).ToLowerInvariant() } else { '' }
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
        $outBytes = $null
        $mime = 'image/png'
        if (-not $usePng) {
            $jpegBytes = Save-JpegBytes $bmp 84
            if ($null -ne $jpegBytes) {
                $outBytes = $jpegBytes
                $mime = 'image/jpeg'
            }
        }
        if ($null -eq $outBytes) {
            $ms = New-Object System.IO.MemoryStream
            $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
            $outBytes = $ms.ToArray()
        }
        $b64 = [System.Convert]::ToBase64String($outBytes)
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

function Write-TerminalOpened($reqId, [string]$engine, [string]$wtMode = '') {
    $res = @{ id = $reqId; ok = $true; action = 'open_terminal'; engine = $engine }
    if ($wtMode) { $res.wtMode = $wtMode }
    Write-B64Response $res
}

function Invoke-NativeCacheCleanup([string]$cacheDir, [string]$currentDllPath) {
    if ([string]::IsNullOrWhiteSpace($cacheDir)) { return }
    if (-not [System.IO.Directory]::Exists($cacheDir)) { return }
    $nowUtc = [DateTime]::UtcNow
    $dllCutoff = $nowUtc.AddHours(-24)
    $tmpCutoff = $nowUtc.AddHours(-1)
    $currentName = if ($currentDllPath) { [System.IO.Path]::GetFileName($currentDllPath) } else { '' }
    $candidates = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    try {
        foreach ($f in [System.IO.Directory]::GetFiles($cacheDir, 'WinExplorerNative-*.dll')) {
            [void]$candidates.Add($f)
        }
        foreach ($f in [System.IO.Directory]::GetFiles($cacheDir, '*.tmp.dll')) {
            [void]$candidates.Add($f)
        }
    } catch {
        return
    }
    foreach ($f in $candidates) {
        try {
            $leaf = [System.IO.Path]::GetFileName($f)
            if ($currentName -and $leaf.Equals($currentName, [System.StringComparison]::OrdinalIgnoreCase)) {
                continue
            }
            $isTmp = $leaf.EndsWith('.tmp.dll', [System.StringComparison]::OrdinalIgnoreCase)
            $cutoff = if ($isTmp) { $tmpCutoff } else { $dllCutoff }
            $mtime = [System.IO.File]::GetLastWriteTimeUtc($f)
            if ($mtime -lt $cutoff) {
                [System.IO.File]::Delete($f)
            }
        } catch {
            # Ignore DLL locked by another live process or transient I/O errors.
        }
    }
}

Write-B64Response @{ ready = $true; pid = $PID }
try { Invoke-NativeCacheCleanup $script:NativeCacheDir $script:NativeDllPath } catch {}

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
            $full = Convert-ToShellPath $target
            $root = [WinExplorerNative]::GetPathRootSafe($full)
            $isDriveRoot = (-not [string]::IsNullOrEmpty($root)) -and ($full.TrimEnd('\').Equals($root.TrimEnd('\'), [System.StringComparison]::OrdinalIgnoreCase))

            if ($isDriveRoot) {
                Open-ExplorerFolder $full
                Write-B64Response @{ id = $reqId; ok = $true; action = 'reveal'; mode = 'root' }
                continue
            }

            $hr = [WinExplorerNative]::RevealItem($full)
            if ($hr -ne 0) {
                throw ("SHOpenFolderAndSelectItems failed with HRESULT 0x{0:X8}" -f $hr)
            }
            $parentDir = [WinExplorerNative]::GetDirectoryNameSafe($full)
            if ($parentDir) {
                Focus-ExplorerFolderWithRetry $parentDir | Out-Null
            }
            Write-B64Response @{ id = $reqId; ok = $true; action = 'reveal'; mode = 'sh_select' }
            continue
        }

        if ($action -eq 'open_folder') {
            $full = Convert-ToShellPath $target
            Open-ExplorerFolder $full
            Write-B64Response @{ id = $reqId; ok = $true; action = 'open_folder' }
            continue
        }

        if ($action -eq 'open') {
            $full = Convert-ToShellPath $target
            if (-not [WinExplorerNative]::PathExists($full)) {
                throw "Path does not exist: $full"
            }
            $workDir = if ([WinExplorerNative]::DirectoryExists($full)) { $full } else { [WinExplorerNative]::GetDirectoryNameSafe($full) }
            $openMode = ''
            $rc = [WinExplorerNative]::OpenItem($full, $workDir, [ref]$openMode)
            if ($rc -le 32) {
                throw ("ShellExecuteW failed with code {0}" -f $rc)
            }
            Write-B64Response @{ id = $reqId; ok = $true; action = 'open'; mode = $openMode }
            continue
        }

        if ($action -eq 'open_terminal') {
            $full = Convert-ToShellPath $target
            if ([WinExplorerNative]::FileExists($full)) {
                $full = [WinExplorerNative]::GetDirectoryNameSafe($full)
            }
            if (-not [WinExplorerNative]::DirectoryExists($full)) {
                throw "Directory does not exist: $full"
            }
            $termApp = if ($null -ne $req.terminalApp -and -not [string]::IsNullOrWhiteSpace([string]$req.terminalApp)) { ([string]$req.terminalApp).ToLowerInvariant() } else { 'auto' }
            $wtMode = if ($null -ne $req.wtMode -and ([string]$req.wtMode) -eq 'new_window') { 'new_window' } else { 'new_tab' }
            [WinExplorerNative]::AllowSetForegroundWindow([WinExplorerNative]::ASFW_ANY) | Out-Null

            if ($termApp -eq 'gitbash' -and (Start-GitBashInDir $full)) {
                Write-TerminalOpened $reqId 'gitbash'
                continue
            }
            if ($termApp -eq 'pwsh' -and (Start-PwshInDir $full)) {
                Write-TerminalOpened $reqId 'pwsh'
                continue
            }
            if ($termApp -eq 'powershell') {
                if (-not (Start-LiteralProcess 'powershell.exe' $full)) {
                    throw "Failed to start Windows PowerShell in: $full"
                }
                Write-TerminalOpened $reqId 'powershell'
                continue
            }
            if (($termApp -eq 'auto' -or $termApp -eq 'wt' -or $termApp -eq 'gitbash') -and (Start-WtInDir $full $wtMode)) {
                Write-TerminalOpened $reqId 'wt' $wtMode
                continue
            }
            if ($termApp -ne 'pwsh' -and (Start-PwshInDir $full)) {
                Write-TerminalOpened $reqId 'pwsh'
                continue
            }
            if (-not (Start-LiteralProcess 'powershell.exe' $full)) {
                throw "Failed to start terminal in: $full"
            }
            Write-TerminalOpened $reqId 'powershell'
            continue
        }

        if ($action -eq 'make_image_thumb') {
            $full = Convert-ToShellPath $target
            if (-not [WinExplorerNative]::FileExists($full)) {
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

        if ($action -eq 'is_cloud_placeholder') {
            if ([string]::IsNullOrWhiteSpace($target)) {
                throw 'No path provided for is_cloud_placeholder'
            }
            $full = Convert-ToShellPath $target
            if ([string]::IsNullOrWhiteSpace($full)) {
                throw 'No path provided for is_cloud_placeholder'
            }
            $isCloud = [WinExplorerNative]::IsCloudPlaceholder($full)
            Write-B64Response @{
                id = $reqId
                ok = $true
                action = 'is_cloud_placeholder'
                isCloudPlaceholder = [bool]$isCloud
            }
            continue
        }

        if ($action -eq 'recycle_items') {
            $rawList = Get-ReqPathList $req $target 'recycle_items'
            $validated = New-Object 'System.Collections.Generic.List[string]'
            foreach ($itemPath in $rawList) {
                try {
                    $validated.Add([WinExplorerNative]::ValidateRecyclablePath($itemPath))
                } catch {
                    if ($null -ne $_.Exception.InnerException) { throw $_.Exception.InnerException.Message }
                    throw
                }
            }
            $toRecycle = New-Object 'System.Collections.Generic.List[string]'
            $seenRecycle = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
            $skipped = 0
            foreach ($full in $validated) {
                if (-not [WinExplorerNative]::PathExists($full)) {
                    $skipped++
                    continue
                }
                if (-not $seenRecycle.Add($full)) {
                    $skipped++
                    continue
                }
                $toRecycle.Add($full)
            }
            if ($toRecycle.Count -eq 0) {
                Write-B64Response @{
                    id = $reqId
                    ok = $true
                    action = 'recycle_items'
                    count = 0
                    paths = @()
                    skipped = $skipped
                }
                continue
            }
            [string[]]$batch = @($toRecycle.ToArray())
            [string[]]$movedArr = New-Object string[] 0
            [string]$failedPath = ''
            [bool]$aborted = $false
            $hr = [WinExplorerNative]::RecycleItems($batch, [ref]$movedArr, [ref]$failedPath, [ref]$aborted)
            $movedCount = if ($null -ne $movedArr) { $movedArr.Length } else { 0 }
            $errPath = if (-not [string]::IsNullOrWhiteSpace($failedPath)) { $failedPath } else { $batch[0] }
            if ($hr -lt 0 -or $aborted) {
                $reason = ("HRESULT 0x{0:X8}, aborted={1}" -f ($hr -band 0xFFFFFFFF), $aborted)
                throw (Format-RecycleFailureMessage $reason $errPath $movedCount)
            }
            if ($movedCount -lt $batch.Length) {
                throw (Format-RecycleFailureMessage 'item still exists' $errPath $movedCount)
            }
            Write-B64Response @{
                id = $reqId
                ok = $true
                action = 'recycle_items'
                count = $movedCount
                paths = @($movedArr)
                skipped = $skipped
            }
            continue
        }

        if ($action -eq 'copy_file') {
            $rawList = Get-ReqPathList $req $target 'copy_file'
            $paths = New-Object 'System.Collections.Generic.List[string]'
            $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
            $skipped = 0
            foreach ($itemPath in $rawList) {
                try { $full = Convert-ToShellPath $itemPath }
                catch { $skipped++; continue }
                if ([string]::IsNullOrWhiteSpace($full)) { $skipped++; continue }
                if (-not $seen.Add($full)) { continue }
                if (-not [WinExplorerNative]::PathExists($full)) {
                    $skipped++
                    continue
                }
                $paths.Add($full)
            }
            if ($paths.Count -eq 0) { throw ("Path does not exist: " + $rawList[0]) }
            $pathArr = $paths.ToArray()
            [WinExplorerNative]::WriteClipboardDropFiles($pathArr)
            Write-B64Response @{ id = $reqId; ok = $true; action = 'copy_file'; count = $pathArr.Length; skipped = $skipped; paths = @($pathArr) }
            continue
        }

        if ($action -eq 'copy_text') {
            $textVal = if ($null -ne $req.text) { [string]$req.text } else { $target }
            if ($textVal.Length -eq 0) {
                [WinExplorerNative]::ClearClipboard()
            } else {
                $textData = New-Object System.Windows.Forms.DataObject
                $textData.SetData([System.Windows.Forms.DataFormats]::UnicodeText, $false, $textVal)
                [System.Windows.Forms.Clipboard]::SetDataObject($textData, $true, 8, 80)
            }
            Write-B64Response @{ id = $reqId; ok = $true; action = 'copy_text' }
            continue
        }

        if ($action -eq 'get_clipboard_files') {
            $imageDir = if ($null -ne $req.imageDir) { [string]$req.imageDir } else { '' }
            $preferText = [bool]$req.preferText
            $result = @{
                id = $reqId
                ok = $true
                action = 'get_clipboard_files'
                kind = 'empty'
                paths = @()
                text = ''
                truncated = $false
            }
            $snapshot = Read-ClipboardSnapshot $imageDir $preferText
            if ($snapshot.kind -eq 'files') {
                $maxDropFiles = 100
                $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
                $out = New-Object 'System.Collections.Generic.List[string]'
                $truncated = $false
                foreach ($item in $snapshot.paths) {
                    if ([string]::IsNullOrWhiteSpace([string]$item)) { continue }
                    try {
                        if (-not [WinExplorerNative]::IsPathRootedSafe([string]$item)) { continue }
                        $full = Convert-ToShellPath ([string]$item)
                    } catch { continue }
                    if ([string]::IsNullOrWhiteSpace($full)) { continue }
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
                $pngBytes = [byte[]]$snapshot.bytes
                if ($pngBytes.Length -gt $MaxClipboardImageBytes) { throw 'Clipboard image exceeds 32 MB limit' }
                $outFile = Save-ClipboardPngBytes $imageDir $pngBytes
                $result.kind = 'image'
                $result.paths = @($outFile)
            } elseif ($snapshot.kind -eq 'image' -and $null -ne $snapshot.image) {
                $img = $snapshot.image
                $pngMs = $null
                try {
                    $maxClipPixels = $MaxClipboardImagePixels
                    $maxClipBytes = $MaxClipboardImageBytes
                    $imgW = [int64]$img.Width
                    $imgH = [int64]$img.Height
                    if ($imgW -le 0 -or $imgH -le 0 -or ($imgW * $imgH) -gt $maxClipPixels) {
                        throw ('Clipboard image dimensions exceed safety limit: ' + $imgW + 'x' + $imgH)
                    }
                    $pngMs = New-Object System.IO.MemoryStream
                    $img.Save($pngMs, [System.Drawing.Imaging.ImageFormat]::Png)
                    $pngBytes = $pngMs.ToArray()
                    if ($pngBytes.Length -gt $maxClipBytes) {
                        throw 'Clipboard image exceeds 32 MB limit'
                    }
                    $outFile = Save-ClipboardPngBytes $imageDir $pngBytes
                    $result.kind = 'image'
                    $result.paths = @($outFile)
                } finally {
                    if ($null -ne $pngMs) { $pngMs.Dispose() }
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
        $errMsg = $_.Exception.Message
        if ($null -ne $_.Exception.InnerException -and $null -ne $_.Exception.InnerException.Message -and $_.Exception.InnerException.Message.StartsWith('CLOUD_PLACEHOLDER:')) {
            $errMsg = $_.Exception.InnerException.Message
        }
        Write-B64Response @{ id = $reqId; ok = $false; error = $errMsg }
    }
}

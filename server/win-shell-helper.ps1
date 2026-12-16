# On-demand idle-recycled STA/MTA helper for Win32 Shell, thumbnail, and fast directory operations.
# Pure ASCII source so Windows PowerShell 5.1 parses it identically under any locale.
# Protocol: one single-line ASCII-escaped JSON request per stdin line -> one single-line ASCII-escaped JSON response per stdout line.

param(
    [switch]$ThumbWorker,
    [int]$IdleTimeoutMs = 0
)

$ErrorActionPreference = 'Stop'

if (-not $ThumbWorker) {
    Add-Type -AssemblyName System.Windows.Forms
}
Add-Type -AssemblyName System.Drawing

$code = @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

[StructLayout(LayoutKind.Sequential)]
public struct SHELL_SIZE {
    public int cx;
    public int cy;
}

[ComImport]
[Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IShellItemImageFactory {
    [PreserveSig]
    int GetImage(SHELL_SIZE size, int flags, out IntPtr phbm);
}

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

public sealed class TransferProgressSink : IFileOperationProgressSink {
    private const uint SIGDN_FILESYSPATH = 0x80058000u;
    public List<string> CreatedPaths { get; private set; }
    public string FirstFailedPath { get; private set; }
    public int FirstErrorHr { get; private set; }

    public TransferProgressSink() {
        CreatedPaths = new List<string>();
    }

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

    private void RecordItemResult(IntPtr psiItem, int hr, IntPtr psiNewlyCreated) {
        if (hr < 0) {
            if (FirstErrorHr == 0) FirstErrorHr = hr;
            if (FirstFailedPath == null) FirstFailedPath = TryGetShellItemPath(psiItem);
        } else {
            string created = TryGetShellItemPath(psiNewlyCreated);
            if (!string.IsNullOrWhiteSpace(created)) {
                CreatedPaths.Add(created);
            }
        }
    }

    public int StartOperations() { return 0; }
    public int FinishOperations(int hrResult) { return 0; }
    public int PreRenameItem(uint dwFlags, IntPtr psiItem, IntPtr pszNewName) { return 0; }
    public int PostRenameItem(uint dwFlags, IntPtr psiItem, IntPtr pszNewName, int hrRename, IntPtr psiNewlyCreated) { return 0; }
    public int PreMoveItem(uint dwFlags, IntPtr psiItem, IntPtr psiDestinationFolder, IntPtr pszNewName) { return 0; }
    public int PostMoveItem(uint dwFlags, IntPtr psiItem, IntPtr psiDestinationFolder, IntPtr pszNewName, int hrMove, IntPtr psiNewlyCreated) {
        RecordItemResult(psiItem, hrMove, psiNewlyCreated);
        return 0;
    }
    public int PreCopyItem(uint dwFlags, IntPtr psiItem, IntPtr psiDestinationFolder, IntPtr pszNewName) { return 0; }
    public int PostCopyItem(uint dwFlags, IntPtr psiItem, IntPtr psiDestinationFolder, IntPtr pszNewName, int hrCopy, IntPtr psiNewlyCreated) {
        RecordItemResult(psiItem, hrCopy, psiNewlyCreated);
        return 0;
    }
    public int PreDeleteItem(uint dwFlags, IntPtr psiItem) { return 0; }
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

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true, EntryPoint = "SHCreateItemFromParsingName")]
    public static extern int SHCreateItemImageFactoryFromParsingName(
        [MarshalAs(UnmanagedType.LPWStr)] string pszPath,
        IntPtr pbc,
        [In] ref Guid riid,
        [MarshalAs(UnmanagedType.Interface)] out IShellItemImageFactory ppv
    );

    [StructLayout(LayoutKind.Sequential)]
    public struct GDI_BITMAP {
        public int bmType;
        public int bmWidth;
        public int bmHeight;
        public int bmWidthBytes;
        public ushort bmPlanes;
        public ushort bmBitsPixel;
        public IntPtr bmBits;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct BITMAPINFOHEADER {
        public uint biSize;
        public int biWidth;
        public int biHeight;
        public ushort biPlanes;
        public ushort biBitCount;
        public uint biCompression;
        public uint biSizeImage;
        public int biXPelsPerMeter;
        public int biYPelsPerMeter;
        public uint biClrUsed;
        public uint biClrImportant;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct BITMAPINFO {
        public BITMAPINFOHEADER bmiHeader;
        public uint bmiColors;
    }

    [DllImport("gdi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool DeleteObject(IntPtr hObject);

    [DllImport("gdi32.dll", EntryPoint = "GetObjectW")]
    public static extern int GetObjectBitmap(IntPtr hgdiobj, int cbBuffer, out GDI_BITMAP lpvObject);

    [DllImport("gdi32.dll")]
    public static extern int GetDIBits(
        IntPtr hdc,
        IntPtr hbm,
        uint start,
        uint cLines,
        byte[] lpvBits,
        ref BITMAPINFO lpbmi,
        uint usage
    );

    [DllImport("user32.dll")]
    public static extern IntPtr GetDC(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

    [DllImport("user32.dll")]
    public static extern uint GetClipboardSequenceNumber();

    public const int CCH_RM_MAX_APP_NAME = 255;
    public const int CCH_RM_MAX_SVC_NAME = 63;
    public const int RM_ERROR_MORE_DATA = 234;

    [StructLayout(LayoutKind.Sequential)]
    public struct RM_UNIQUE_PROCESS {
        public int dwProcessId;
        public FILETIME_NATIVE ProcessStartTime;
    }

    public enum RM_APP_TYPE {
        RmUnknownApp = 0,
        RmMainWindow = 1,
        RmOtherWindow = 2,
        RmService = 3,
        RmExplorer = 4,
        RmConsole = 5,
        RmCritical = 1000
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct RM_PROCESS_INFO {
        public RM_UNIQUE_PROCESS Process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = CCH_RM_MAX_APP_NAME + 1)]
        public string strAppName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = CCH_RM_MAX_SVC_NAME + 1)]
        public string strServiceShortName;
        public RM_APP_TYPE ApplicationType;
        public uint AppStatus;
        public uint TSSessionId;
        [MarshalAs(UnmanagedType.Bool)]
        public bool bRestartable;
    }

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    public static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags, StringBuilder strSessionKey);

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    public static extern int RmRegisterResources(
        uint pSessionHandle,
        uint nFiles,
        string[] rgsFilenames,
        uint nApplications,
        IntPtr rgApplications,
        uint nServices,
        string[] rgsServiceNames
    );

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    public static extern int RmGetList(
        uint dwSessionHandle,
        out uint pnProcInfoNeeded,
        ref uint pnProcInfo,
        [In, Out] RM_PROCESS_INFO[] rgAffectedApps,
        ref uint lpdwRebootReasons
    );

    [DllImport("rstrtmgr.dll")]
    public static extern int RmEndSession(uint pSessionHandle);

    public sealed class LockingProcessInfo {
        public int pid;
        public string name;
        public string appType;
    }

    public sealed class ShellThumbResult {
        public string dataUrl;
        public int width;
        public int height;
    }

    private static readonly Guid IID_IShellItemImageFactory = new Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b");
    public const int SIIGBF_RESIZETOFIT = 0x00;
    public const int SIIGBF_BIGGERSIZEOK = 0x01;
    public const int SIIGBF_MEMORYONLY = 0x02;
    public const int SIIGBF_ICONONLY = 0x04;
    public const int SIIGBF_THUMBNAILONLY = 0x08;

    [DllImport("shell32.dll")]
    public static extern void ILFree(IntPtr pidl);

    [DllImport("shell32.dll")]
    public static extern IntPtr ILFindLastID(IntPtr pidl);

    [DllImport("shell32.dll")]
    public static extern int SHOpenFolderAndSelectItems(
        IntPtr pidlFolder,
        uint cidl,
        [MarshalAs(UnmanagedType.LPArray)] IntPtr[] apidl,
        uint dwFlags
    );

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern int SHGetKnownFolderPath(
        [In] ref Guid rfid,
        uint dwFlags,
        IntPtr hToken,
        out IntPtr ppszPath
    );

    [DllImport("ole32.dll")]
    public static extern void CoTaskMemFree(IntPtr pv);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct SHELLEXECUTEINFOW {
        public int cbSize;
        public uint fMask;
        public IntPtr hwnd;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpVerb;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpFile;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpParameters;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpDirectory;
        public int nShow;
        public IntPtr hInstApp;
        public IntPtr lpIDList;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpClass;
        public IntPtr hkeyClass;
        public uint dwHotKey;
        public IntPtr hIconOrMonitor;
        public IntPtr hProcess;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool ShellExecuteExW(ref SHELLEXECUTEINFOW lpExecInfo);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct OPENASINFO {
        [MarshalAs(UnmanagedType.LPWStr)] public string pcszFile;
        [MarshalAs(UnmanagedType.LPWStr)] public string pcszClass;
        public uint oaifInFlags;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern int SHOpenWithDialog(IntPtr hwndParent, ref OPENASINFO oai);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern bool SHObjectProperties(
        IntPtr hwnd,
        uint shopObjectType,
        [MarshalAs(UnmanagedType.LPWStr)] string pszObjectName,
        [MarshalAs(UnmanagedType.LPWStr)] string pszPropertyPage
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

    [StructLayout(LayoutKind.Sequential)]
    public struct BY_HANDLE_FILE_INFORMATION {
        public uint dwFileAttributes;
        public FILETIME_NATIVE ftCreationTime;
        public FILETIME_NATIVE ftLastAccessTime;
        public FILETIME_NATIVE ftLastWriteTime;
        public uint dwVolumeSerialNumber;
        public uint nFileSizeHigh;
        public uint nFileSizeLow;
        public uint nNumberOfLinks;
        public uint nFileIndexHigh;
        public uint nFileIndexLow;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetFileInformationByHandle(
        SafeFileHandle hFile,
        out BY_HANDLE_FILE_INFORMATION lpFileInformation
    );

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

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr CreateWindowExW(
        uint dwExStyle,
        string lpClassName,
        string lpWindowName,
        uint dwStyle,
        int x,
        int y,
        int nWidth,
        int nHeight,
        IntPtr hWndParent,
        IntPtr hMenu,
        IntPtr hInstance,
        IntPtr lpParam
    );

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern uint RegisterClipboardFormatW(string lpszFormat);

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

    [StructLayout(LayoutKind.Sequential)]
    public struct FILETIME_NATIVE {
        public uint dwLowDateTime;
        public uint dwHighDateTime;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct WIN32_FIND_DATAW {
        public uint dwFileAttributes;
        public FILETIME_NATIVE ftCreationTime;
        public FILETIME_NATIVE ftLastAccessTime;
        public FILETIME_NATIVE ftLastWriteTime;
        public uint nFileSizeHigh;
        public uint nFileSizeLow;
        public uint dwReserved0;
        public uint dwReserved1;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string cFileName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)]
        public string cAlternateFileName;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr FindFirstFileExW(
        string lpFileName,
        int fInfoLevelId,
        out WIN32_FIND_DATAW lpFindFileData,
        int fSearchOp,
        IntPtr lpSearchFilter,
        uint dwAdditionalFlags
    );

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool FindNextFileW(
        IntPtr hFindFile,
        out WIN32_FIND_DATAW lpFindFileData
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool FindClose(IntPtr hFindFile);

    public sealed class FastDirEntry {
        public string name;
        public bool isDirectory;
        public bool isHidden;
        public bool isSystem;
        public long size;
        public long mtimeMs;
        public bool isSymlink;
        public uint reparseTag;
        public bool isCloudPlaceholder;
    }

    public const int ASFW_ANY = -1;
    public const int SW_SHOWNORMAL = 1;
    public const int SW_RESTORE = 9;
    public const uint SEE_MASK_NOASYNC = 0x00000100;
    public const uint SEE_MASK_FLAG_NO_UI = 0x00000400;
    public const uint OAIF_ALLOW_REGISTRATION = 0x00000001;
    public const uint OAIF_EXEC = 0x00000004;
    private const uint CF_HDROP = 15;
    private const uint GMEM_MOVEABLE = 0x0002;
    private const uint GMEM_ZEROINIT = 0x0040;
    private const uint DROPEFFECT_COPY = 1;
    private const uint DROPEFFECT_MOVE = 2;
    private const uint SHOP_FILEPATH = 0x00000002;
    public const uint FOF_RENAMEONCOLLISION = 0x0008;
    private const uint KF_FLAG_DEFAULT = 0;

    private static readonly IntPtr HWND_MESSAGE = new IntPtr(-3);
    private static IntPtr _clipboardHwnd = IntPtr.Zero;
    private static bool _clipboardHwndInitialized = false;
    private static uint _cfPreferredDropEffect = 0;

    private static readonly Guid FOLDERID_Desktop = new Guid("B4BFCC3A-DB2C-424C-B029-7FE99A87C641");
    private static readonly Guid FOLDERID_Downloads = new Guid("374DE290-123F-4565-9164-39C4925E467B");
    private static readonly Guid FOLDERID_Documents = new Guid("FDD39AD0-238F-46AF-ADB4-6C85480369C7");

    public const uint DRIVE_REMOVABLE = 2;
    public const uint DRIVE_FIXED = 3;
    public const uint DRIVE_REMOTE = 4;
    public const uint DRIVE_CDROM = 5;
    public const uint DRIVE_RAMDISK = 6;

    public const uint INVALID_FILE_ATTRIBUTES = 0xFFFFFFFF;
    public const uint FILE_ATTRIBUTE_HIDDEN = 0x00000002;
    public const uint FILE_ATTRIBUTE_SYSTEM = 0x00000004;
    public const uint FILE_ATTRIBUTE_DIRECTORY = 0x10;
    public const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;
    public const uint FILE_ATTRIBUTE_OFFLINE = 0x00001000;
    public const uint FILE_ATTRIBUTE_RECALL_ON_OPEN = 0x00040000;
    public const uint FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS = 0x00400000;
    public const uint IO_REPARSE_TAG_SYMLINK = 0xA000000C;
    public const uint IO_REPARSE_TAG_MOUNT_POINT = 0xA0000003;
    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);
    private const int FindExInfoBasic = 1;
    private const int FindExSearchNameMatch = 0;
    private const uint FIND_FIRST_EX_LARGE_FETCH = 2;
    private const int ERROR_FILE_NOT_FOUND = 2;
    private const int ERROR_NO_MORE_FILES = 18;
    private const int ERROR_INVALID_PARAMETER = 87;
    private const long FILETIME_UNIX_EPOCH_TICKS = 116444736000000000L;
    private const uint GENERIC_READ = 0x80000000;
    private const uint FILE_SHARE_READ_WRITE_DELETE = 0x00000007;
    private const uint OPEN_EXISTING = 3;
    private const uint FILE_ATTRIBUTE_NORMAL = 0x80;
    private const uint FILE_FLAG_OPEN_NO_RECALL = 0x00100000;
    private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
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

    public static bool IsSymlinkOrMountPoint(string path) {
        uint attr = GetAttributesSafe(path);
        if (attr == INVALID_FILE_ATTRIBUTES || (attr & FILE_ATTRIBUTE_REPARSE_POINT) == 0) {
            return false;
        }
        string extPath = ToExtendedPath(path).TrimEnd('\\', '/');
        if (string.IsNullOrEmpty(extPath) || extPath.EndsWith(":", StringComparison.Ordinal)) {
            return false;
        }
        WIN32_FIND_DATAW fd;
        IntPtr handle = FindFirstFileExW(
            extPath,
            FindExInfoBasic,
            out fd,
            FindExSearchNameMatch,
            IntPtr.Zero,
            0u
        );
        if (handle == INVALID_HANDLE_VALUE) {
            string plainTrimmed = path.TrimEnd('\\', '/');
            if (!string.Equals(extPath, plainTrimmed, StringComparison.Ordinal)) {
                handle = FindFirstFileExW(
                    plainTrimmed,
                    FindExInfoBasic,
                    out fd,
                    FindExSearchNameMatch,
                    IntPtr.Zero,
                    0u
                );
            }
            if (handle == INVALID_HANDLE_VALUE) {
                return false;
            }
        }
        try {
            if ((fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0) {
                return false;
            }
            return fd.dwReserved0 == IO_REPARSE_TAG_SYMLINK || fd.dwReserved0 == IO_REPARSE_TAG_MOUNT_POINT;
        } finally {
            FindClose(handle);
        }
    }

    private static bool TryGetResolvedTargetInfoNoRecall(string path, out BY_HANDLE_FILE_INFORMATION info) {
        info = new BY_HANDLE_FILE_INFORMATION();
        if (string.IsNullOrWhiteSpace(path)) return false;
        string extPath = ToExtendedPath(path);
        uint flags = FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_NO_RECALL;
        SafeFileHandle handle = CreateFileW(
            extPath,
            0u,
            FILE_SHARE_READ_WRITE_DELETE,
            IntPtr.Zero,
            OPEN_EXISTING,
            flags,
            IntPtr.Zero
        );
        if ((handle == null || handle.IsInvalid) && !string.Equals(extPath, path, StringComparison.Ordinal)) {
            if (handle != null) handle.Dispose();
            handle = CreateFileW(
                path,
                0u,
                FILE_SHARE_READ_WRITE_DELETE,
                IntPtr.Zero,
                OPEN_EXISTING,
                flags,
                IntPtr.Zero
            );
        }
        if (handle == null || handle.IsInvalid) {
            if (handle != null) handle.Dispose();
            return false;
        }
        try {
            return GetFileInformationByHandle(handle, out info);
        } finally {
            handle.Dispose();
        }
    }

    public static uint GetResolvedTargetAttributesNoRecall(string path) {
        BY_HANDLE_FILE_INFORMATION info;
        return TryGetResolvedTargetInfoNoRecall(path, out info) ? info.dwFileAttributes : INVALID_FILE_ATTRIBUTES;
    }

    public static long GetResolvedFileLengthNoRecall(string path) {
        BY_HANDLE_FILE_INFORMATION info;
        if (!TryGetResolvedTargetInfoNoRecall(path, out info)) return -1L;
        return ((long)info.nFileSizeHigh << 32) | (uint)info.nFileSizeLow;
    }

    public static bool IsCloudPlaceholder(string path) {
        uint attr = GetAttributesSafe(path);
        if (IsCloudPlaceholderAttributes(attr)) {
            return true;
        }
        if (attr == INVALID_FILE_ATTRIBUTES || (attr & FILE_ATTRIBUTE_REPARSE_POINT) == 0) {
            return false;
        }
        if (!IsSymlinkOrMountPoint(path)) {
            return false;
        }
        // Follow symlink/junction to its final target without triggering OneDrive recall.
        return IsCloudPlaceholderAttributes(GetResolvedTargetAttributesNoRecall(path));
    }

    public static bool IsReparsePoint(string path) {
        uint attr = GetAttributesSafe(path);
        return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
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

    public static IntPtr GetClipboardOwnerHwnd() {
        if (!_clipboardHwndInitialized) {
            _clipboardHwndInitialized = true;
            try {
                IntPtr hwnd = CreateWindowExW(
                    0,
                    "STATIC",
                    "WinExplorerClipboardOwner",
                    0,
                    0, 0, 0, 0,
                    HWND_MESSAGE,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    IntPtr.Zero
                );
                if (hwnd != IntPtr.Zero) {
                    _clipboardHwnd = hwnd;
                }
            } catch {
                _clipboardHwnd = IntPtr.Zero;
            }
        }
        return _clipboardHwnd;
    }

    private static void OpenClipboardWithRetry(int maxAttempts, int delayMs) {
        IntPtr owner = GetClipboardOwnerHwnd();
        int lastErr = 0;
        for (int i = 0; i < maxAttempts; i++) {
            if (OpenClipboard(owner)) return;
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
        WriteClipboardDropFiles(paths, false);
    }

    public static void WriteClipboardDropFiles(string[] paths, bool cut) {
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

        IntPtr hDrop = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, (UIntPtr)totalBytes);
        if (hDrop == IntPtr.Zero) {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        IntPtr hEffect = IntPtr.Zero;
        bool ownsDropHGlobal = true;
        bool ownsEffectHGlobal = false;
        try {
            IntPtr ptr = GlobalLock(hDrop);
            if (ptr == IntPtr.Zero) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            try {
                Marshal.Copy(payload, 0, ptr, totalBytes);
            } finally {
                GlobalUnlock(hDrop);
            }

            if (_cfPreferredDropEffect == 0) {
                _cfPreferredDropEffect = RegisterClipboardFormatW("Preferred DropEffect");
            }
            if (_cfPreferredDropEffect != 0) {
                hEffect = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, (UIntPtr)4);
                if (hEffect != IntPtr.Zero) {
                    ownsEffectHGlobal = true;
                    IntPtr effectPtr = GlobalLock(hEffect);
                    if (effectPtr != IntPtr.Zero) {
                        try {
                            Marshal.WriteInt32(effectPtr, (int)(cut ? DROPEFFECT_MOVE : DROPEFFECT_COPY));
                        } finally {
                            GlobalUnlock(hEffect);
                        }
                    } else {
                        GlobalFree(hEffect);
                        hEffect = IntPtr.Zero;
                        ownsEffectHGlobal = false;
                    }
                }
            }

            OpenClipboardWithRetry(8, 80);
            try {
                if (!EmptyClipboard()) {
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                }
                if (SetClipboardData(CF_HDROP, hDrop) == IntPtr.Zero) {
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                }
                ownsDropHGlobal = false;
                if (_cfPreferredDropEffect != 0 && hEffect != IntPtr.Zero) {
                    if (SetClipboardData(_cfPreferredDropEffect, hEffect) != IntPtr.Zero) {
                        ownsEffectHGlobal = false;
                    }
                }
            } finally {
                CloseClipboard();
            }
        } finally {
            if (ownsDropHGlobal && hDrop != IntPtr.Zero) {
                GlobalFree(hDrop);
            }
            if (ownsEffectHGlobal && hEffect != IntPtr.Zero) {
                GlobalFree(hEffect);
            }
        }
    }

    public static string[] ReadClipboardDropFiles() {
        string effect;
        return ReadClipboardDropFilesWithEffect(out effect);
    }

    public static string[] ReadClipboardDropFilesWithEffect(out string effect) {
        effect = "copy";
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
            if (_cfPreferredDropEffect == 0) {
                _cfPreferredDropEffect = RegisterClipboardFormatW("Preferred DropEffect");
            }
            if (_cfPreferredDropEffect != 0) {
                IntPtr hEff = GetClipboardData(_cfPreferredDropEffect);
                if (hEff != IntPtr.Zero) {
                    IntPtr pEff = GlobalLock(hEff);
                    if (pEff != IntPtr.Zero) {
                        try {
                            uint effVal = unchecked((uint)Marshal.ReadInt32(pEff));
                            if ((effVal & DROPEFFECT_MOVE) != 0 && (effVal & DROPEFFECT_COPY) == 0) {
                                effect = "move";
                            }
                        } finally {
                            GlobalUnlock(hEff);
                        }
                    }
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

    public static string GetKnownFolderPath(string kind) {
        if (string.IsNullOrWhiteSpace(kind)) return "";
        Guid rfid;
        string k = kind.Trim().ToLowerInvariant();
        if (k == "desktop") {
            rfid = FOLDERID_Desktop;
        } else if (k == "downloads") {
            rfid = FOLDERID_Downloads;
        } else if (k == "documents") {
            rfid = FOLDERID_Documents;
        } else {
            return "";
        }
        IntPtr ptr = IntPtr.Zero;
        try {
            int hr = SHGetKnownFolderPath(ref rfid, KF_FLAG_DEFAULT, IntPtr.Zero, out ptr);
            if (hr < 0 || ptr == IntPtr.Zero) return "";
            string resolved = Marshal.PtrToStringUni(ptr);
            return string.IsNullOrWhiteSpace(resolved) ? "" : resolved;
        } catch {
            return "";
        } finally {
            if (ptr != IntPtr.Zero) {
                CoTaskMemFree(ptr);
            }
        }
    }

    public static string[] ListDrivesCompact() {
        uint mask = GetLogicalDrives();
        List<string> list = new List<string>();
        // A: (0) through Z: (25)
        for (int i = 0; i < 26; i++) {
            if ((mask & (1u << i)) == 0) continue;
            char letter = (char)('A' + i);
            string root = letter + ":\\";
            uint dt = GetDriveTypeW(root);
            if (dt == DRIVE_FIXED) {
                list.Add(letter + "|fixed|" + GetVolumeLabelSafe(root));
            } else if (dt == DRIVE_RAMDISK) {
                list.Add(letter + "|ramdisk|" + GetVolumeLabelSafe(root));
            } else if (dt == DRIVE_REMOVABLE) {
                // Local removable check avoids empty floppy or card reader slots
                if (Directory.Exists(root)) {
                    list.Add(letter + "|removable|" + GetVolumeLabelSafe(root));
                }
            } else if (dt == DRIVE_CDROM) {
                // Only expose optical drives with mounted media
                if (Directory.Exists(root)) {
                    list.Add(letter + "|cdrom|" + GetVolumeLabelSafe(root));
                }
            } else if (dt == DRIVE_REMOTE) {
                // Avoid blocking I/O on offline mapped network drives
                list.Add(letter + "|network|");
            }
        }
        return list.ToArray();
    }

    public static int HResultFromWin32(int err) {
        if (err <= 0) return err;
        return unchecked((int)(0x80070000u | ((uint)err & 0xFFFFu)));
    }

    public static long ShellExecuteNoUi(string verb, string file, string parameters, string workDir, int nShow, out int win32Error) {
        win32Error = 0;
        SHELLEXECUTEINFOW sei = new SHELLEXECUTEINFOW();
        sei.cbSize = Marshal.SizeOf(typeof(SHELLEXECUTEINFOW));
        sei.fMask = SEE_MASK_FLAG_NO_UI | SEE_MASK_NOASYNC;
        sei.hwnd = IntPtr.Zero;
        sei.lpVerb = verb;
        sei.lpFile = file;
        sei.lpParameters = parameters;
        sei.lpDirectory = workDir;
        sei.nShow = nShow;
        bool ok = ShellExecuteExW(ref sei);
        int err = ok ? 0 : Marshal.GetLastWin32Error();
        if (sei.hProcess != IntPtr.Zero) {
            CloseHandle(sei.hProcess);
        }
        long hInst = sei.hInstApp.ToInt64();
        if (ok) {
            return hInst > 32 ? hInst : 33;
        }
        win32Error = err;
        if (hInst > 0 && hInst <= 32) {
            return hInst;
        }
        if (err > 0) {
            return err <= 32 ? err : HResultFromWin32(err);
        }
        return 0;
    }

    public static long OpenItem(string path, string workDir, out string mode) {
        string shellPath = ToShellPath(path);
        string shellWorkDir = string.IsNullOrWhiteSpace(workDir) ? null : ToShellPath(workDir);
        AllowSetForegroundWindow(ASFW_ANY);
        int win32Error;
        long rc = ShellExecuteNoUi(null, shellPath, null, shellWorkDir, SW_SHOWNORMAL, out win32Error);
        if (rc > 32) {
            mode = "shell_open";
            return rc;
        }
        // ERROR_NO_ASSOCIATION (1155), SE_ERR_NOASSOC (31), or SE_ERR_ASSOCINCOMPLETE (27):
        // launch Windows "Open With" dialog on a dedicated background STA thread so the
        // STA worker never blocks or hits the 10s helper timeout while the dialog is open.
        if (win32Error == 1155 || rc == 31 || rc == 27) {
            AllowSetForegroundWindow(ASFW_ANY);
            string openAsTarget = shellPath;
            Thread openWithThread = new Thread(() => {
                try {
                    AllowSetForegroundWindow(ASFW_ANY);
                    OPENASINFO oai = new OPENASINFO();
                    oai.pcszFile = openAsTarget;
                    oai.pcszClass = null;
                    oai.oaifInFlags = OAIF_ALLOW_REGISTRATION | OAIF_EXEC;
                    SHOpenWithDialog(IntPtr.Zero, ref oai);
                } catch {
                    // Non-fatal: dialog cancelled or failed on background STA thread.
                }
            });
            openWithThread.SetApartmentState(ApartmentState.STA);
            openWithThread.IsBackground = true;
            openWithThread.Start();
            mode = "openas";
            return 33;
        }
        mode = "error";
        if (win32Error == 1223) {
            return HResultFromWin32(win32Error);
        }
        if (win32Error > 32) {
            return HResultFromWin32(win32Error);
        }
        if (win32Error > 0) {
            return win32Error;
        }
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

    public static int RevealItems(string parentDir, string[] paths) {
        if (paths == null || paths.Length == 0) {
            return unchecked((int)0x80070057);
        }
        if (paths.Length == 1) {
            return RevealItem(paths[0]);
        }
        string parentShell = ToShellPath(parentDir);
        IntPtr parentPidl = ILCreateFromPathW(parentShell);
        if (parentPidl == IntPtr.Zero) {
            return unchecked((int)0x80070002);
        }
        List<IntPtr> fullPidls = new List<IntPtr>(paths.Length);
        List<IntPtr> childPidls = new List<IntPtr>(paths.Length);
        try {
            for (int i = 0; i < paths.Length; i++) {
                string childShell = ToShellPath(paths[i]);
                if (string.IsNullOrEmpty(childShell)) continue;
                IntPtr fullPidl = ILCreateFromPathW(childShell);
                if (fullPidl == IntPtr.Zero) continue;
                fullPidls.Add(fullPidl);
                IntPtr relPidl = ILFindLastID(fullPidl);
                if (relPidl != IntPtr.Zero) {
                    childPidls.Add(relPidl);
                }
            }
            if (childPidls.Count == 0) {
                return unchecked((int)0x80070002);
            }
            AllowSetForegroundWindow(ASFW_ANY);
            return SHOpenFolderAndSelectItems(parentPidl, (uint)childPidls.Count, childPidls.ToArray(), 0);
        } finally {
            for (int i = 0; i < fullPidls.Count; i++) {
                if (fullPidls[i] != IntPtr.Zero) {
                    ILFree(fullPidls[i]);
                }
            }
            ILFree(parentPidl);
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

    public static void ShowProperties(string path) {
        string shellPath = ToShellPath(path);
        AllowSetForegroundWindow(ASFW_ANY);
        string targetPath = shellPath;
        Thread propThread = new Thread(() => {
            try {
                AllowSetForegroundWindow(ASFW_ANY);
                SHObjectProperties(IntPtr.Zero, SHOP_FILEPATH, targetPath, null);
            } catch {
                // Non-fatal: dialog cancelled or closed.
            }
        });
        propThread.SetApartmentState(ApartmentState.STA);
        propThread.IsBackground = true;
        propThread.Start();
    }

    private static string NormalizeTrimmedDir(string p) {
        string norm = ToShellPath(p);
        if (string.IsNullOrEmpty(norm)) return "";
        if (norm.Length > 3) norm = norm.TrimEnd('\\', '/');
        return norm;
    }

    public static int TransferItems(
        string[] sources,
        string destDir,
        bool isMove,
        bool renameOnCollision,
        out string[] createdPaths,
        out int transferredCount,
        out string failedPath,
        out bool aborted
    ) {
        createdPaths = new string[0];
        transferredCount = 0;
        failedPath = null;
        aborted = false;
        if (sources == null || sources.Length == 0) {
            return 0;
        }
        string destShell = NormalizeTrimmedDir(destDir);
        if (string.IsNullOrWhiteSpace(destShell) || !DirectoryExists(destShell)) {
            failedPath = destDir;
            return unchecked((int)0x80070003);
        }
        List<string> validSources = new List<string>(sources.Length);
        string destPrefix = destShell.EndsWith("\\", StringComparison.Ordinal) ? destShell : (destShell + "\\");
        for (int i = 0; i < sources.Length; i++) {
            string srcShell = NormalizeTrimmedDir(sources[i]);
            if (string.IsNullOrWhiteSpace(srcShell) || !PathExists(srcShell)) {
                failedPath = sources[i];
                return unchecked((int)0x80070002);
            }
            if (DirectoryExists(srcShell)) {
                string srcPrefix = srcShell.EndsWith("\\", StringComparison.Ordinal) ? srcShell : (srcShell + "\\");
                if (string.Equals(srcShell, destShell, StringComparison.OrdinalIgnoreCase) ||
                    destPrefix.StartsWith(srcPrefix, StringComparison.OrdinalIgnoreCase)) {
                    failedPath = srcShell;
                    return unchecked((int)0x80070057);
                }
            }
            if (isMove) {
                string srcParent = GetDirectoryNameSafe(srcShell);
                if (!string.IsNullOrEmpty(srcParent) &&
                    string.Equals(NormalizeTrimmedDir(srcParent), destShell, StringComparison.OrdinalIgnoreCase)) {
                    continue;
                }
            }
            validSources.Add(srcShell);
        }
        transferredCount = validSources.Count;
        if (validSources.Count == 0) {
            return 0;
        }

        Type fileOpType = Type.GetTypeFromCLSID(CLSID_FileOperation, true);
        IFileOperation fileOp = null;
        IShellItem destItem = null;
        List<IShellItem> srcItems = new List<IShellItem>(validSources.Count);
        TransferProgressSink sink = new TransferProgressSink();
        uint adviseCookie = 0;
        bool advised = false;
        try {
            fileOp = (IFileOperation)Activator.CreateInstance(fileOpType);
            uint flags = FOF_SILENT | FOF_NOCONFIRMATION | FOF_ALLOWUNDO | FOF_NOERRORUI | FOFX_EARLYFAILURE;
            if (renameOnCollision) {
                flags |= FOF_RENAMEONCOLLISION;
            }
            int hr = fileOp.SetOperationFlags(flags);
            if (hr < 0) {
                failedPath = validSources[0];
                return hr;
            }
            hr = fileOp.Advise(sink, out adviseCookie);
            if (hr < 0) {
                failedPath = validSources[0];
                return hr;
            }
            advised = true;
            Guid iid = IID_IShellItem;
            hr = SHCreateItemFromParsingName(destShell, IntPtr.Zero, ref iid, out destItem);
            if (hr < 0 || destItem == null) {
                failedPath = destShell;
                return hr < 0 ? hr : unchecked((int)0x80070003);
            }
            for (int i = 0; i < validSources.Count; i++) {
                string srcShell = validSources[i];
                IShellItem srcItem = null;
                hr = SHCreateItemFromParsingName(srcShell, IntPtr.Zero, ref iid, out srcItem);
                if (hr < 0 || srcItem == null) {
                    if (srcItem != null && Marshal.IsComObject(srcItem)) {
                        try { Marshal.FinalReleaseComObject(srcItem); } catch {}
                    }
                    failedPath = srcShell;
                    return hr < 0 ? hr : unchecked((int)0x80070002);
                }
                srcItems.Add(srcItem);
                hr = isMove
                    ? fileOp.MoveItem(srcItem, destItem, null, IntPtr.Zero)
                    : fileOp.CopyItem(srcItem, destItem, null, IntPtr.Zero);
                if (hr < 0) {
                    failedPath = srcShell;
                    return hr;
                }
            }
            hr = fileOp.PerformOperations();
            bool anyAborted = false;
            fileOp.GetAnyOperationsAborted(out anyAborted);
            aborted = anyAborted;
            createdPaths = sink.CreatedPaths.ToArray();
            if (hr >= 0 && sink.FirstErrorHr < 0) {
                hr = sink.FirstErrorHr;
            }
            failedPath = sink.FirstFailedPath ?? (hr < 0 || aborted ? validSources[0] : null);
            return hr;
        } finally {
            if (advised && fileOp != null) {
                try { fileOp.Unadvise(adviseCookie); } catch {}
            }
            for (int i = 0; i < srcItems.Count; i++) {
                IShellItem it = srcItems[i];
                if (it != null && Marshal.IsComObject(it)) {
                    try { Marshal.FinalReleaseComObject(it); } catch {}
                }
            }
            if (destItem != null && Marshal.IsComObject(destItem)) {
                try { Marshal.FinalReleaseComObject(destItem); } catch {}
            }
            if (fileOp != null && Marshal.IsComObject(fileOp)) {
                try { Marshal.FinalReleaseComObject(fileOp); } catch {}
            }
        }
    }

    private static readonly object _stdinLock = new object();
    private static readonly Queue<string> _stdinQueue = new Queue<string>();
    private static readonly AutoResetEvent _stdinEvent = new AutoResetEvent(false);
    private static bool _stdinReaderStarted = false;
    private static bool _stdinEof = false;

    private static void EnsureStdinReaderStarted() {
        lock (_stdinLock) {
            if (_stdinReaderStarted) return;
            _stdinReaderStarted = true;
            Thread reader = new Thread(() => {
                try {
                    while (true) {
                        string line = Console.In.ReadLine();
                        lock (_stdinLock) {
                            if (line == null) {
                                _stdinEof = true;
                                _stdinEvent.Set();
                                return;
                            }
                            _stdinQueue.Enqueue(line);
                            _stdinEvent.Set();
                        }
                    }
                } catch {
                    lock (_stdinLock) {
                        _stdinEof = true;
                        _stdinEvent.Set();
                    }
                }
            });
            reader.IsBackground = true;
            reader.Start();
        }
    }

    public static string ReadStdinLineWithTimeout(int timeoutMs, out bool timedOut) {
        timedOut = false;
        EnsureStdinReaderStarted();
        long deadline = timeoutMs > 0 ? (Stopwatch.GetTimestamp() + (long)((double)timeoutMs * Stopwatch.Frequency / 1000.0)) : 0L;
        while (true) {
            lock (_stdinLock) {
                if (_stdinQueue.Count > 0) {
                    return _stdinQueue.Dequeue();
                }
                if (_stdinEof) {
                    return null;
                }
            }
            int waitMs;
            if (timeoutMs <= 0) {
                waitMs = Timeout.Infinite;
            } else {
                long remainingTicks = deadline - Stopwatch.GetTimestamp();
                if (remainingTicks <= 0) {
                    timedOut = true;
                    return null;
                }
                waitMs = (int)Math.Ceiling((double)remainingTicks * 1000.0 / Stopwatch.Frequency);
                if (waitMs <= 0) waitMs = 1;
            }
            if (!_stdinEvent.WaitOne(waitMs)) {
                lock (_stdinLock) {
                    if (_stdinQueue.Count > 0) {
                        return _stdinQueue.Dequeue();
                    }
                    if (_stdinEof) {
                        return null;
                    }
                }
                timedOut = true;
                return null;
            }
        }
    }

    public static string EscapeAsciiJson(string json) {
        if (string.IsNullOrEmpty(json)) return "";
        bool needsEscape = false;
        for (int i = 0; i < json.Length; i++) {
            char c = json[i];
            if (c >= 0x7F || c == '\r' || c == '\n') {
                needsEscape = true;
                break;
            }
        }
        if (!needsEscape) return json;
        StringBuilder sb = new StringBuilder(json.Length + 64);
        for (int i = 0; i < json.Length; i++) {
            char c = json[i];
            if (c == '\r' || c == '\n') {
                sb.Append(' ');
            } else if (c >= 0x7F) {
                sb.Append("\\u");
                sb.Append(((int)c).ToString("x4"));
            } else {
                sb.Append(c);
            }
        }
        return sb.ToString();
    }

    private static void AppendJsonEscapedString(StringBuilder sb, string s) {
        sb.Append('"');
        if (!string.IsNullOrEmpty(s)) {
            for (int i = 0; i < s.Length; i++) {
                char c = s[i];
                switch (c) {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20 || c >= 0x7F) {
                            sb.Append("\\u");
                            sb.Append(((int)c).ToString("x4"));
                        } else {
                            sb.Append(c);
                        }
                        break;
                }
            }
        }
        sb.Append('"');
    }

    private static long FileTimeToUnixMs(FILETIME_NATIVE ft) {
        long ticks = ((long)ft.dwHighDateTime << 32) | (uint)ft.dwLowDateTime;
        if (ticks <= 0) return 0L;
        return (ticks - FILETIME_UNIX_EPOCH_TICKS) / 10000L;
    }

    private static string NormalizeSearchDir(string dirPath) {
        if (string.IsNullOrWhiteSpace(dirPath)) {
            throw new ArgumentException("Directory path is empty.");
        }
        string s = dirPath.Trim().Replace('/', '\\');
        if (!s.StartsWith("\\\\?\\") && !s.StartsWith("\\\\.\\")) {
            try {
                s = Path.GetFullPath(s);
            } catch (PathTooLongException) {
                s = NormalizeLexicalLongPath(s);
            }
            s = ToExtendedPath(s);
        }
        while (s.Length > 0 && s[s.Length - 1] == '\\') {
            s = s.Substring(0, s.Length - 1);
        }
        return s;
    }

    public static FastDirEntry[] ListDirectoryFast(string dirPath, bool includeHidden, int maxEntries) {
        bool truncated;
        return ListDirectoryFast(dirPath, includeHidden, maxEntries, out truncated);
    }

    public static FastDirEntry[] ListDirectoryFast(string dirPath, bool includeHidden, int maxEntries, out bool truncated) {
        truncated = false;
        string normDir = NormalizeSearchDir(dirPath);
        string pattern = normDir + "\\*";
        WIN32_FIND_DATAW fd;
        IntPtr handle = FindFirstFileExW(
            pattern,
            FindExInfoBasic,
            out fd,
            FindExSearchNameMatch,
            IntPtr.Zero,
            FIND_FIRST_EX_LARGE_FETCH
        );
        if (handle == INVALID_HANDLE_VALUE) {
            int err = Marshal.GetLastWin32Error();
            if (err == ERROR_INVALID_PARAMETER) {
                handle = FindFirstFileExW(
                    pattern,
                    FindExInfoBasic,
                    out fd,
                    FindExSearchNameMatch,
                    IntPtr.Zero,
                    0u
                );
                if (handle == INVALID_HANDLE_VALUE) {
                    err = Marshal.GetLastWin32Error();
                }
            }
            if (handle == INVALID_HANDLE_VALUE) {
                if ((err == ERROR_FILE_NOT_FOUND || err == ERROR_NO_MORE_FILES) && DirectoryExists(dirPath)) {
                    return new FastDirEntry[0];
                }
                throw new Win32Exception(err);
            }
        }

        List<FastDirEntry> list = new List<FastDirEntry>(maxEntries > 0 && maxEntries < 256 ? maxEntries : 128);
        try {
            do {
                string name = fd.cFileName;
                if (string.IsNullOrEmpty(name) || name == "." || name == "..") {
                    continue;
                }
                uint attr = fd.dwFileAttributes;
                bool isDirectory = (attr & FILE_ATTRIBUTE_DIRECTORY) != 0;
                bool isHidden = (attr & FILE_ATTRIBUTE_HIDDEN) != 0 || name[0] == '.';
                bool isSystem = (attr & FILE_ATTRIBUTE_SYSTEM) != 0;
                if (!includeHidden && (isHidden || isSystem)) {
                    continue;
                }
                if (maxEntries > 0 && list.Count >= maxEntries) {
                    truncated = true;
                    break;
                }
                bool isReparse = (attr & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
                uint reparseTag = isReparse ? fd.dwReserved0 : 0u;
                bool isSymlink = isReparse && (fd.dwReserved0 == IO_REPARSE_TAG_SYMLINK || fd.dwReserved0 == IO_REPARSE_TAG_MOUNT_POINT);
                bool isCloud = IsCloudPlaceholderAttributes(attr);
                long size = isDirectory ? 0L : (((long)fd.nFileSizeHigh << 32) | (uint)fd.nFileSizeLow);
                long mtimeMs = FileTimeToUnixMs(fd.ftLastWriteTime);

                FastDirEntry entry = new FastDirEntry();
                entry.name = name;
                entry.isDirectory = isDirectory;
                entry.isHidden = isHidden;
                entry.isSystem = isSystem;
                entry.size = size;
                entry.mtimeMs = mtimeMs;
                entry.isSymlink = isSymlink;
                entry.reparseTag = reparseTag;
                entry.isCloudPlaceholder = isCloud;
                list.Add(entry);
            } while (FindNextFileW(handle, out fd));
        } finally {
            FindClose(handle);
        }
        return list.ToArray();
    }

    public static string ListDirectoryFastResponseJson(object reqId, string dirPath, bool includeHidden, int maxEntries) {
        bool truncated;
        FastDirEntry[] entries = ListDirectoryFast(dirPath, includeHidden, maxEntries, out truncated);
        StringBuilder sb = new StringBuilder(Math.Max(256, entries.Length * 160));
        sb.Append("{\"id\":");
        if (reqId == null) {
            sb.Append("null");
        } else if (reqId is int || reqId is long || reqId is double || reqId is decimal) {
            sb.Append(Convert.ToString(reqId, System.Globalization.CultureInfo.InvariantCulture));
        } else {
            AppendJsonEscapedString(sb, reqId.ToString());
        }
        sb.Append(",\"ok\":true,\"action\":\"list_dir_fast\",\"truncated\":");
        sb.Append(truncated ? "true" : "false");
        sb.Append(",\"entries\":[");
        for (int i = 0; i < entries.Length; i++) {
            if (i > 0) sb.Append(',');
            FastDirEntry e = entries[i];
            sb.Append("{\"name\":");
            AppendJsonEscapedString(sb, e.name);
            sb.Append(",\"isDirectory\":");
            sb.Append(e.isDirectory ? "true" : "false");
            sb.Append(",\"isHidden\":");
            sb.Append(e.isHidden ? "true" : "false");
            sb.Append(",\"isSystem\":");
            sb.Append(e.isSystem ? "true" : "false");
            sb.Append(",\"size\":");
            sb.Append(e.size);
            sb.Append(",\"mtimeMs\":");
            sb.Append(e.mtimeMs);
            sb.Append(",\"isSymlink\":");
            sb.Append(e.isSymlink ? "true" : "false");
            sb.Append(",\"reparseTag\":");
            sb.Append(e.reparseTag);
            sb.Append(",\"isCloudPlaceholder\":");
            sb.Append(e.isCloudPlaceholder ? "true" : "false");
            sb.Append('}');
        }
        sb.Append("]}");
        return sb.ToString();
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

    private static string FormatRmAppType(RM_APP_TYPE appType) {
        switch (appType) {
            case RM_APP_TYPE.RmMainWindow: return "main_window";
            case RM_APP_TYPE.RmOtherWindow: return "other_window";
            case RM_APP_TYPE.RmService: return "service";
            case RM_APP_TYPE.RmExplorer: return "explorer";
            case RM_APP_TYPE.RmConsole: return "console";
            case RM_APP_TYPE.RmCritical: return "critical";
            default: return "unknown";
        }
    }

    private static string ResolveLockingProcessName(int pid, string appName, string svcName) {
        try {
            using (Process proc = Process.GetProcessById(pid)) {
                string procName = proc.ProcessName;
                if (!string.IsNullOrWhiteSpace(procName)) {
                    return procName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
                        ? procName
                        : (procName + ".exe");
                }
            }
        } catch {
            // Fall back to Restart Manager reported app or service name.
        }
        if (!string.IsNullOrWhiteSpace(appName)) return appName.Trim();
        if (!string.IsNullOrWhiteSpace(svcName)) return svcName.Trim();
        return "PID " + pid;
    }

    public static LockingProcessInfo[] FindLockingProcesses(string[] paths) {
        if (paths == null || paths.Length == 0) {
            return new LockingProcessInfo[0];
        }
        List<string> validPaths = new List<string>(paths.Length);
        HashSet<string> seenPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (int i = 0; i < paths.Length; i++) {
            string raw = paths[i];
            if (string.IsNullOrWhiteSpace(raw)) continue;
            string shellPath = ToShellPath(raw);
            if (string.IsNullOrWhiteSpace(shellPath)) continue;
            if (seenPaths.Add(shellPath)) {
                validPaths.Add(shellPath);
            }
        }
        if (validPaths.Count == 0) {
            return new LockingProcessInfo[0];
        }

        uint sessionHandle = 0;
        bool sessionStarted = false;
        StringBuilder sessionKey = new StringBuilder(64);
        sessionKey.Append(Guid.NewGuid().ToString("N"));
        try {
            int rc = RmStartSession(out sessionHandle, 0, sessionKey);
            if (rc != 0) {
                return new LockingProcessInfo[0];
            }
            sessionStarted = true;

            rc = RmRegisterResources(
                sessionHandle,
                (uint)validPaths.Count,
                validPaths.ToArray(),
                0u,
                IntPtr.Zero,
                0u,
                null
            );
            if (rc != 0) {
                return new LockingProcessInfo[0];
            }

            uint needed = 0;
            uint count = 0;
            uint rebootReasons = 0;
            RM_PROCESS_INFO[] infos = null;
            rc = RmGetList(sessionHandle, out needed, ref count, null, ref rebootReasons);
            for (int attempt = 0; attempt < 5 && rc == RM_ERROR_MORE_DATA; attempt++) {
                uint alloc = needed > 0 ? needed : (count + 16u);
                if (alloc > 4096u) alloc = 4096u;
                count = alloc;
                infos = new RM_PROCESS_INFO[alloc];
                rc = RmGetList(sessionHandle, out needed, ref count, infos, ref rebootReasons);
            }
            if (rc != 0 || infos == null || count == 0) {
                return new LockingProcessInfo[0];
            }

            List<LockingProcessInfo> results = new List<LockingProcessInfo>(Math.Min((int)count, 10));
            HashSet<int> seenPids = new HashSet<int>();
            int limit = (int)Math.Min(count, (uint)infos.Length);
            for (int i = 0; i < limit && results.Count < 10; i++) {
                int pid = infos[i].Process.dwProcessId;
                if (pid <= 0 || !seenPids.Add(pid)) continue;
                LockingProcessInfo entry = new LockingProcessInfo();
                entry.pid = pid;
                entry.name = ResolveLockingProcessName(pid, infos[i].strAppName, infos[i].strServiceShortName);
                entry.appType = FormatRmAppType(infos[i].ApplicationType);
                results.Add(entry);
            }
            return results.ToArray();
        } finally {
            if (sessionStarted) {
                try { RmEndSession(sessionHandle); } catch {}
            }
        }
    }

    private static Bitmap BitmapFromHbitmapPreservingAlpha(IntPtr hbm) {
        GDI_BITMAP bm;
        int got = GetObjectBitmap(hbm, Marshal.SizeOf(typeof(GDI_BITMAP)), out bm);
        if (got > 0 && bm.bmWidth > 0 && bm.bmHeight > 0 && bm.bmBitsPixel == 32) {
            int w = bm.bmWidth;
            int h = bm.bmHeight;
            long byteLen = (long)w * (long)h * 4L;
            if (w <= 8192 && h <= 8192 && byteLen > 0 && byteLen <= 268435456L) {
                byte[] pixels = new byte[(int)byteLen];
                BITMAPINFO bmi = new BITMAPINFO();
                bmi.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER));
                bmi.bmiHeader.biWidth = w;
                bmi.bmiHeader.biHeight = -h;
                bmi.bmiHeader.biPlanes = 1;
                bmi.bmiHeader.biBitCount = 32;
                bmi.bmiHeader.biCompression = 0;

                int lines = 0;
                IntPtr hdc = GetDC(IntPtr.Zero);
                try {
                    if (hdc != IntPtr.Zero) {
                        lines = GetDIBits(hdc, hbm, 0, (uint)h, pixels, ref bmi, 0);
                    }
                } finally {
                    if (hdc != IntPtr.Zero) {
                        ReleaseDC(IntPtr.Zero, hdc);
                    }
                }

                if (lines > 0) {
                    bool hasNonZeroAlpha = false;
                    for (int i = 3; i < pixels.Length; i += 4) {
                        if (pixels[i] != 0) {
                            hasNonZeroAlpha = true;
                            break;
                        }
                    }
                    if (hasNonZeroAlpha) {
                        Bitmap argbBmp = null;
                        BitmapData bmpData = null;
                        try {
                            argbBmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
                            bmpData = argbBmp.LockBits(
                                new Rectangle(0, 0, w, h),
                                ImageLockMode.WriteOnly,
                                PixelFormat.Format32bppArgb
                            );
                            int rowBytes = w * 4;
                            if (bmpData.Stride == rowBytes) {
                                Marshal.Copy(pixels, 0, bmpData.Scan0, pixels.Length);
                            } else {
                                for (int y = 0; y < h; y++) {
                                    IntPtr dstRow = new IntPtr(bmpData.Scan0.ToInt64() + (long)y * bmpData.Stride);
                                    Marshal.Copy(pixels, y * rowBytes, dstRow, rowBytes);
                                }
                            }
                            argbBmp.UnlockBits(bmpData);
                            bmpData = null;
                            Bitmap result = argbBmp;
                            argbBmp = null;
                            return result;
                        } finally {
                            if (bmpData != null && argbBmp != null) {
                                try { argbBmp.UnlockBits(bmpData); } catch {}
                            }
                            if (argbBmp != null) {
                                try { argbBmp.Dispose(); } catch {}
                            }
                        }
                    }
                }
            }
        }
        return Image.FromHbitmap(hbm);
    }

    public static ShellThumbResult MakeShellThumbnailPng(string path, int maxEdge) {
        return MakeShellThumbnailPng(path, maxEdge, false);
    }

    public static ShellThumbResult MakeShellThumbnailPng(string path, int maxEdge, bool allowIconFallback) {
        if (string.IsNullOrWhiteSpace(path)) {
            throw new ArgumentException("Missing path for make_shell_thumb");
        }
        string shellPath = ToShellPath(path);
        if (string.IsNullOrWhiteSpace(shellPath)) {
            throw new ArgumentException("Missing path for make_shell_thumb");
        }
        if (IsCloudPlaceholder(shellPath)) {
            throw new IOException("CLOUD_PLACEHOLDER: \u8be5\u6587\u4ef6\u4e3a OneDrive \u4ec5\u8054\u673a\u5360\u4f4d\u6587\u4ef6\uff0c\u672a\u4e0b\u8f7d\u5230\u672c\u5730");
        }
        if (!PathExists(shellPath)) {
            throw new FileNotFoundException("Path does not exist: " + shellPath);
        }
        if (maxEdge < 32) maxEdge = 32;
        if (maxEdge > 1024) maxEdge = 1024;

        IShellItemImageFactory factory = null;
        IntPtr hbm = IntPtr.Zero;
        Bitmap rawBmp = null;
        Bitmap resizedBmp = null;
        Graphics g = null;
        MemoryStream ms = null;
        try {
            Guid iid = IID_IShellItemImageFactory;
            int hr = SHCreateItemImageFactoryFromParsingName(shellPath, IntPtr.Zero, ref iid, out factory);
            if (hr < 0 || factory == null) {
                throw new InvalidOperationException("NO_SHELL_THUMB");
            }
            SHELL_SIZE sz;
            sz.cx = maxEdge;
            sz.cy = maxEdge;
            int flags = SIIGBF_RESIZETOFIT | SIIGBF_THUMBNAILONLY | SIIGBF_BIGGERSIZEOK;
            hr = factory.GetImage(sz, flags, out hbm);
            if ((hr < 0 || hbm == IntPtr.Zero) && allowIconFallback) {
                if (hbm != IntPtr.Zero) {
                    DeleteObject(hbm);
                    hbm = IntPtr.Zero;
                }
                hr = factory.GetImage(sz, SIIGBF_RESIZETOFIT | SIIGBF_ICONONLY, out hbm);
            }
            if (hr < 0 || hbm == IntPtr.Zero) {
                throw new InvalidOperationException("NO_SHELL_THUMB");
            }

            rawBmp = BitmapFromHbitmapPreservingAlpha(hbm);
            Bitmap outBmp = rawBmp;
            int origW = rawBmp.Width;
            int origH = rawBmp.Height;
            int longest = Math.Max(origW, origH);
            if (longest > maxEdge) {
                double scale = (double)maxEdge / (double)longest;
                int tw = Math.Max(1, (int)Math.Round(origW * scale));
                int th = Math.Max(1, (int)Math.Round(origH * scale));
                resizedBmp = new Bitmap(tw, th, PixelFormat.Format32bppArgb);
                g = Graphics.FromImage(resizedBmp);
                g.Clear(Color.Transparent);
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.SmoothingMode = SmoothingMode.HighQuality;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.DrawImage(rawBmp, 0, 0, tw, th);
                outBmp = resizedBmp;
            }

            ms = new MemoryStream();
            outBmp.Save(ms, ImageFormat.Png);
            ShellThumbResult res = new ShellThumbResult();
            res.dataUrl = "data:image/png;base64," + Convert.ToBase64String(ms.ToArray());
            res.width = outBmp.Width;
            res.height = outBmp.Height;
            return res;
        } finally {
            if (ms != null) { try { ms.Dispose(); } catch {} }
            if (g != null) { try { g.Dispose(); } catch {} }
            if (resizedBmp != null) { try { resizedBmp.Dispose(); } catch {} }
            if (rawBmp != null) { try { rawBmp.Dispose(); } catch {} }
            if (hbm != IntPtr.Zero) { try { DeleteObject(hbm); } catch {} }
            if (factory != null && Marshal.IsComObject(factory)) {
                try { Marshal.ReleaseComObject(factory); } catch {}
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
            Add-Type -TypeDefinition $code -Language CSharp -ReferencedAssemblies System.Drawing -OutputAssembly $tmpDll -OutputType Library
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
    Add-Type -TypeDefinition $code -Language CSharp -ReferencedAssemblies System.Drawing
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

function Focus-ExplorerFolderWithRetry([string]$folderPath, [int]$maxRetries = 2, [int]$delayMs = 40) {
    if (Focus-ExplorerFolder $folderPath) { return $true }
    for ($i = 0; $i -lt $maxRetries; $i++) {
        [System.Threading.Thread]::Sleep($delayMs)
        if (Focus-ExplorerFolder $folderPath) { return $true }
    }
    return $false
}

function Invoke-ShellOpen([string]$filePath, $arguments, [string]$workDir) {
    $win32Err = 0
    $rc = [WinExplorerNative]::ShellExecuteNoUi('open', $filePath, $arguments, $workDir, [WinExplorerNative]::SW_SHOWNORMAL, [ref]$win32Err)
    if ($rc -le 32 -and $win32Err -gt 32) {
        return [long][WinExplorerNative]::HResultFromWin32($win32Err)
    }
    return $rc
}

function Open-ExplorerFolder([string]$folderPath) {
    # Give Explorer the target explicitly; multiple tabs may share the same HWND.
    [WinExplorerNative]::AllowSetForegroundWindow([WinExplorerNative]::ASFW_ANY) | Out-Null
    $rc = Invoke-ShellOpen $folderPath $null $folderPath
    if ($rc -le 32) {
        if ($rc -lt 0) {
            throw ("ShellExecuteExW failed with HRESULT 0x{0:X8}" -f ($rc -band 0xFFFFFFFF))
        }
        throw ("ShellExecuteExW failed with code {0}" -f $rc)
    }
    Focus-ExplorerFolderWithRetry $folderPath | Out-Null
}

$MaxClipboardImageBytes = 33554432
$MaxClipboardImagePixels = [int64]67108864
$MaxCopyImageFileBytes = 26214400
$MaxClipboardTextChars = 65536

function Limit-ClipboardText($text, [int]$maxChars = $MaxClipboardTextChars) {
    if ($null -eq $text) {
        return @{ text = ''; truncated = $false }
    }
    $s = [string]$text
    if ($maxChars -le 0 -or $s.Length -le $maxChars) {
        return @{ text = $s; truncated = $false }
    }
    $cut = $maxChars
    if ($cut -gt 0 -and [char]::IsHighSurrogate($s[$cut - 1])) {
        $cut--
    }
    return @{
        text = $s.Substring(0, $cut)
        truncated = $true
    }
}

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
        $dropEffect = 'copy'
        try {
            $dropPaths = [WinExplorerNative]::ReadClipboardDropFilesWithEffect([ref]$dropEffect)
        } catch {
            $dropPaths = $null
            $dropEffect = 'copy'
        }
        if ($null -eq $dropPaths) {
            $dropPaths = $dataObj.GetData([System.Windows.Forms.DataFormats]::FileDrop, $true)
        }
        if ($null -ne $dropPaths) {
            return @{ kind = 'files'; paths = $dropPaths; dropEffect = $dropEffect }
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

function Save-ClipboardPngBytes([string]$imageDir, [byte[]]$pngBytes, [string]$nameStyle = 'hash') {
    [void][System.IO.Directory]::CreateDirectory($imageDir)
    if ($nameStyle -eq 'timestamp') {
        $stamp = [DateTime]::Now.ToString('yyyyMMdd-HHmmss')
        $baseName = 'pasted-' + $stamp
        $tmpPath = [System.IO.Path]::Combine($imageDir, ('.win-explorer-' + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.png.tmp'))
        try {
            [System.IO.File]::WriteAllBytes($tmpPath, $pngBytes)
            for ($idx = 1; $idx -le 999; $idx++) {
                $candName = if ($idx -eq 1) { $baseName + '.png' } else { $baseName + '-' + $idx + '.png' }
                $outPath = [System.IO.Path]::Combine($imageDir, $candName)
                if ([System.IO.File]::Exists($outPath)) { continue }
                try {
                    [System.IO.File]::Move($tmpPath, $outPath)
                    return $outPath
                } catch [System.IO.IOException] {
                    if ([System.IO.File]::Exists($outPath)) { continue }
                    throw
                }
            }
            throw 'Too many pasted image filename collisions'
        } finally {
            if ([System.IO.File]::Exists($tmpPath)) {
                try { [System.IO.File]::Delete($tmpPath) } catch {}
            }
        }
    }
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

function Find-WtExe {
    $cmd = Get-Command 'wt.exe' -CommandType Application -ErrorAction SilentlyContinue
    if ($null -ne $cmd -and $cmd.Source -and [WinExplorerNative]::FileExists($cmd.Source)) {
        return $cmd.Source
    }
    if ($env:LOCALAPPDATA) {
        $candidate = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\wt.exe'
        if ([WinExplorerNative]::FileExists($candidate)) {
            return $candidate
        }
    }
    return $null
}

function Find-PwshExe {
    $cmd = Get-Command 'pwsh.exe' -CommandType Application -ErrorAction SilentlyContinue
    if ($null -ne $cmd -and $cmd.Source -and [WinExplorerNative]::FileExists($cmd.Source)) {
        return $cmd.Source
    }
    $candidates = @()
    if ($env:ProgramFiles) {
        $candidates += (Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe')
        $candidates += (Join-Path $env:ProgramFiles 'PowerShell\7-preview\pwsh.exe')
    }
    if ($env:LOCALAPPDATA) {
        $candidates += (Join-Path $env:LOCALAPPDATA 'Microsoft\PowerShell\7\pwsh.exe')
    }
    foreach ($p in $candidates) {
        if ($p -and [WinExplorerNative]::FileExists($p)) { return $p }
    }
    return $null
}

function Start-WtInDir([string]$dirPath, [string]$wtMode) {
    $wt = Find-WtExe
    if (-not $wt) { return $false }
    $argStr = Format-WtArgs $dirPath $wtMode
    $rc = Invoke-ShellOpen $wt $argStr $dirPath
    return ($rc -gt 32)
}

function Start-LiteralProcess([string]$filePath, [string]$workDir) {
    $rc = Invoke-ShellOpen $filePath $null $workDir
    return ($rc -gt 32)
}

function Start-PwshInDir([string]$dirPath) {
    $pwsh = Find-PwshExe
    if (-not $pwsh) { return $false }
    return (Start-LiteralProcess $pwsh $dirPath)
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

function Invoke-ApplyExifOrientation([System.Drawing.Image]$img) {
    if ($null -eq $img) { return }
    try {
        $propIds = $img.PropertyIdList
        if ($null -eq $propIds -or -not ($propIds -contains 0x0112)) { return }
        $prop = $img.GetPropertyItem(0x0112)
        if ($null -eq $prop -or $null -eq $prop.Value -or $prop.Value.Length -lt 2) { return }
        $orientation = [System.BitConverter]::ToUInt16($prop.Value, 0)
        $flipType = [System.Drawing.RotateFlipType]::RotateNoneFlipNone
        switch ($orientation) {
            2 { $flipType = [System.Drawing.RotateFlipType]::RotateNoneFlipX }
            3 { $flipType = [System.Drawing.RotateFlipType]::Rotate180FlipNone }
            4 { $flipType = [System.Drawing.RotateFlipType]::RotateNoneFlipY }
            5 { $flipType = [System.Drawing.RotateFlipType]::Rotate90FlipX }
            6 { $flipType = [System.Drawing.RotateFlipType]::Rotate90FlipNone }
            7 { $flipType = [System.Drawing.RotateFlipType]::Rotate270FlipX }
            8 { $flipType = [System.Drawing.RotateFlipType]::Rotate270FlipNone }
        }
        if ($flipType -ne [System.Drawing.RotateFlipType]::RotateNoneFlipNone) {
            $img.RotateFlip($flipType)
            try { $img.RemovePropertyItem(0x0112) } catch {}
        }
    } catch {
        # Ignore malformed EXIF metadata so valid image pixels still render.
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
        $rawW = [int]$src.Width
        $rawH = [int]$src.Height
        if ($rawW -le 0 -or $rawH -le 0) { throw 'Invalid image dimensions' }
        if (([int64]$rawW * [int64]$rawH) -gt $MaxClipboardImagePixels) {
            throw ('Image dimensions exceed safety limit: ' + $rawW + 'x' + $rawH)
        }
        Invoke-ApplyExifOrientation $src
        $origW = [int]$src.Width
        $origH = [int]$src.Height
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

function Copy-ImageFileToClipboard([string]$filePath) {
    if ([string]::IsNullOrWhiteSpace($filePath)) {
        throw 'Missing path for copy_image'
    }
    $full = Convert-ToShellPath $filePath
    if (-not [WinExplorerNative]::FileExists($full)) {
        throw ('Image file does not exist: ' + $full)
    }
    $fs = [WinExplorerNative]::OpenFileRead($full)
    $src = $null
    $bmp = $null
    $g = $null
    $pngStream = $null
    try {
        if ($fs.Length -gt $MaxCopyImageFileBytes) {
            throw 'Image file exceeds 25 MB limit'
        }
        try {
            $src = [System.Drawing.Image]::FromStream($fs, $false, $false)
        } catch {
            throw 'Unsupported or invalid image file'
        }
        $rawW = [int]$src.Width
        $rawH = [int]$src.Height
        if ($rawW -le 0 -or $rawH -le 0) {
            throw 'Unsupported or invalid image file'
        }
        if (([int64]$rawW * [int64]$rawH) -gt $MaxClipboardImagePixels) {
            throw ('Clipboard image dimensions exceed safety limit: ' + $rawW + 'x' + $rawH)
        }
        Invoke-ApplyExifOrientation $src
        $w = [int]$src.Width
        $h = [int]$src.Height
        $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceCopy
        $destRect = New-Object System.Drawing.Rectangle(0, 0, $w, $h)
        $g.DrawImage($src, $destRect, 0, 0, $w, $h, [System.Drawing.GraphicsUnit]::Pixel)
        $g.Dispose()
        $g = $null
        # Release source image and file stream immediately so the source file is unlocked before clipboard I/O.
        $src.Dispose()
        $src = $null
        $fs.Dispose()
        $fs = $null

        $pngStream = New-Object System.IO.MemoryStream
        $bmp.Save($pngStream, [System.Drawing.Imaging.ImageFormat]::Png)
        $pngLen = [int64]$pngStream.Length
        if ($pngLen -gt $MaxClipboardImageBytes) {
            throw 'Clipboard image exceeds 32 MB limit'
        }
        $pngStream.Position = 0
        $dataObj = New-Object System.Windows.Forms.DataObject
        $dataObj.SetData('PNG', $false, $pngStream)
        $dataObj.SetImage($bmp)
        [System.Windows.Forms.Clipboard]::SetDataObject($dataObj, $true, 8, 80)
        return @{
            path = $full
            width = $w
            height = $h
            bytes = $pngLen
            formats = @('PNG', 'DIB')
        }
    } finally {
        if ($null -ne $g) { $g.Dispose() }
        if ($null -ne $src) { $src.Dispose() }
        if ($null -ne $fs) { $fs.Dispose() }
        if ($null -ne $pngStream) { $pngStream.Dispose() }
        if ($null -ne $bmp) { $bmp.Dispose() }
    }
}

function Format-RecycleFailureMessage([string]$reason, [string]$itemPath, [int]$movedCount) {
    $movedPrefix = if ($movedCount -gt 0) { "already moved $movedCount, " } else { '' }
    return "Failed to move to Recycle Bin ($movedPrefix$reason): $itemPath"
}

$script:WinRtInitialized = $false
$script:WinRtAsTaskGeneric = $null

function Initialize-WinRtRuntime {
    if ($script:WinRtInitialized) { return }
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $script:WinRtAsTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    } | Select-Object -First 1)
    if ($null -eq $script:WinRtAsTaskGeneric) {
        throw 'WINRT_UNAVAILABLE: System.WindowsRuntimeSystemExtensions.AsTask not found'
    }
    $script:WinRtInitialized = $true
}

function Invoke-WinRtAsync($asyncOp, [type]$resultType) {
    Initialize-WinRtRuntime
    $asTask = $script:WinRtAsTaskGeneric.MakeGenericMethod($resultType)
    $task = $asTask.Invoke($null, @($asyncOp))
    return $task.GetAwaiter().GetResult()
}

function Resolve-LnkShortcut([string]$filePath) {
    if ([string]::IsNullOrWhiteSpace($filePath)) {
        throw 'Missing path for resolve_lnk'
    }
    $full = Convert-ToShellPath $filePath
    if (-not $full.EndsWith('.lnk', [System.StringComparison]::OrdinalIgnoreCase)) {
        throw ('Not a .lnk shortcut file: ' + $full)
    }
    if (-not [WinExplorerNative]::FileExists($full)) {
        throw ('Shortcut file does not exist: ' + $full)
    }
    if ([WinExplorerNative]::IsCloudPlaceholder($full)) {
        throw 'CLOUD_PLACEHOLDER: Shortcut file is a OneDrive cloud-only placeholder'
    }
    $wsh = $null
    $sc = $null
    try {
        $wsh = New-Object -ComObject WScript.Shell
        $sc = $wsh.CreateShortcut($full)
        return @{
            path = $full
            targetPath = if ($null -ne $sc.TargetPath) { [string]$sc.TargetPath } else { '' }
            arguments = if ($null -ne $sc.Arguments) { [string]$sc.Arguments } else { '' }
            workingDirectory = if ($null -ne $sc.WorkingDirectory) { [string]$sc.WorkingDirectory } else { '' }
            description = if ($null -ne $sc.Description) { [string]$sc.Description } else { '' }
            iconLocation = if ($null -ne $sc.IconLocation) { [string]$sc.IconLocation } else { '' }
        }
    } finally {
        Release-ComObj $sc
        Release-ComObj $wsh
    }
}

function Invoke-OcrImageFile([string]$filePath) {
    if ([string]::IsNullOrWhiteSpace($filePath)) {
        throw 'Missing path for ocr_image'
    }
    $full = Convert-ToShellPath $filePath
    if (-not [WinExplorerNative]::FileExists($full)) {
        throw ('Image file does not exist: ' + $full)
    }
    if ([WinExplorerNative]::IsCloudPlaceholder($full)) {
        throw 'CLOUD_PLACEHOLDER: Image file is a OneDrive cloud-only placeholder'
    }
    $resolvedLen = [WinExplorerNative]::GetResolvedFileLengthNoRecall($full)
    if ($resolvedLen -lt 0) {
        $fi = New-Object System.IO.FileInfo($full)
        $resolvedLen = [int64]$fi.Length
    }
    if ($resolvedLen -gt $MaxCopyImageFileBytes) {
        throw 'Image file exceeds 25 MB limit'
    }

    try {
        Initialize-WinRtRuntime
        [void][Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
        [void][Windows.Storage.FileAccessMode, Windows.Storage, ContentType=WindowsRuntime]
        [void][Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
        [void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
        [void][Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
        [void][Windows.Graphics.Imaging.BitmapPixelFormat, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
        [void][Windows.Graphics.Imaging.BitmapAlphaMode, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
        [void][Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime]
        [void][Windows.Media.Ocr.OcrResult, Windows.Media.Ocr, ContentType=WindowsRuntime]
    } catch {
        throw ('OCR_UNAVAILABLE: Windows Runtime OCR API is not available: ' + $_.Exception.Message)
    }

    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    if ($null -eq $engine) {
        $langs = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
        if ($null -ne $langs -and $langs.Count -gt 0) {
            $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langs[0])
        }
    }
    if ($null -eq $engine) {
        throw 'OCR_UNAVAILABLE: No Windows OCR language pack installed'
    }

    $stream = $null
    $softBmp = $null
    $ocrBmp = $null
    try {
        $storageFile = Invoke-WinRtAsync ([Windows.Storage.StorageFile]::GetFileFromPathAsync($full)) ([Windows.Storage.StorageFile])
        $stream = Invoke-WinRtAsync ($storageFile.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
        $decoder = Invoke-WinRtAsync ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $pw = [int64]$decoder.PixelWidth
        $ph = [int64]$decoder.PixelHeight
        if ($pw -le 0 -or $ph -le 0) {
            throw 'Unsupported or invalid image file'
        }
        if (($pw * $ph) -gt $MaxClipboardImagePixels) {
            throw ('Image dimensions exceed safety limit: ' + $pw + 'x' + $ph)
        }
        $maxOcrDim = [int64][Windows.Media.Ocr.OcrEngine]::MaxImageDimension
        if ($maxOcrDim -gt 0 -and ($pw -gt $maxOcrDim -or $ph -gt $maxOcrDim)) {
            throw ('Image dimensions exceed Windows OCR limit: ' + $pw + 'x' + $ph)
        }
        $softBmp = Invoke-WinRtAsync ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $targetBmp = $softBmp
        if (
            $softBmp.BitmapPixelFormat -ne [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8 -and
            $softBmp.BitmapPixelFormat -ne [Windows.Graphics.Imaging.BitmapPixelFormat]::Gray8
        ) {
            $ocrBmp = [Windows.Graphics.Imaging.SoftwareBitmap]::Convert(
                $softBmp,
                [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,
                [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied
            )
            $targetBmp = $ocrBmp
        }
        $ocrResult = Invoke-WinRtAsync ($engine.RecognizeAsync($targetBmp)) ([Windows.Media.Ocr.OcrResult])
        $lines = New-Object 'System.Collections.Generic.List[string]'
        if ($null -ne $ocrResult -and $null -ne $ocrResult.Lines) {
            foreach ($ln in $ocrResult.Lines) {
                if ($null -ne $ln -and $null -ne $ln.Text) {
                    $lines.Add([string]$ln.Text)
                }
            }
        }
        $langTag = if ($null -ne $engine.RecognizerLanguage -and -not [string]::IsNullOrWhiteSpace([string]$engine.RecognizerLanguage.LanguageTag)) {
            [string]$engine.RecognizerLanguage.LanguageTag
        } else {
            ''
        }
        return @{
            text = [string]::Join("`n", $lines.ToArray())
            language = $langTag
            lineCount = $lines.Count
        }
    } finally {
        if ($null -ne $ocrBmp) { try { $ocrBmp.Dispose() } catch {} }
        if ($null -ne $softBmp) { try { $softBmp.Dispose() } catch {} }
        if ($null -ne $stream) { try { $stream.Dispose() } catch {} }
    }
}

function Save-WinRtClipboardBitmap($content, [string]$saveDir) {
    if ([string]::IsNullOrWhiteSpace($saveDir)) {
        throw 'Missing saveDir for clipboard history image materialization'
    }
    $bmpRef = Invoke-WinRtAsync ($content.GetBitmapAsync()) ([Windows.Storage.Streams.RandomAccessStreamReference])
    $winrtStream = $null
    $netStream = $null
    $img = $null
    $pngMs = $null
    try {
        $winrtStream = Invoke-WinRtAsync ($bmpRef.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
        $netStream = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($winrtStream)
        $img = [System.Drawing.Image]::FromStream($netStream, $false, $false)
        $w = [int64]$img.Width
        $h = [int64]$img.Height
        if ($w -le 0 -or $h -le 0 -or ($w * $h) -gt $MaxClipboardImagePixels) {
            throw ('Clipboard image dimensions exceed safety limit: ' + $w + 'x' + $h)
        }
        $pngMs = New-Object System.IO.MemoryStream
        $img.Save($pngMs, [System.Drawing.Imaging.ImageFormat]::Png)
        $pngBytes = $pngMs.ToArray()
        if ($pngBytes.Length -gt $MaxClipboardImageBytes) {
            throw 'Clipboard image exceeds 32 MB limit'
        }
        return (Save-ClipboardPngBytes $saveDir $pngBytes 'timestamp')
    } finally {
        if ($null -ne $pngMs) { try { $pngMs.Dispose() } catch {} }
        if ($null -ne $img) { try { $img.Dispose() } catch {} }
        if ($null -ne $netStream) { try { $netStream.Dispose() } catch {} }
        if ($null -ne $winrtStream) { try { $winrtStream.Dispose() } catch {} }
    }
}

function Get-WinRtClipboardHistorySource {
    try {
        Initialize-WinRtRuntime
        [void][Windows.ApplicationModel.DataTransfer.Clipboard, Windows.ApplicationModel.DataTransfer, ContentType=WindowsRuntime]
        [void][Windows.ApplicationModel.DataTransfer.ClipboardHistoryItemsResult, Windows.ApplicationModel.DataTransfer, ContentType=WindowsRuntime]
        [void][Windows.ApplicationModel.DataTransfer.ClipboardHistoryItem, Windows.ApplicationModel.DataTransfer, ContentType=WindowsRuntime]
        [void][Windows.ApplicationModel.DataTransfer.StandardDataFormats, Windows.ApplicationModel.DataTransfer, ContentType=WindowsRuntime]
        [void][Windows.Storage.Streams.RandomAccessStreamReference, Windows.Storage.Streams, ContentType=WindowsRuntime]
        [void][Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType=WindowsRuntime]
    } catch {
        return @{ enabled = $false; status = 'Unavailable'; items = $null; textFmt = ''; bmpFmt = '' }
    }

    $isEnabled = $false
    try {
        $isEnabled = [bool][Windows.ApplicationModel.DataTransfer.Clipboard]::IsHistoryEnabled()
    } catch {
        return @{ enabled = $false; status = 'Unavailable'; items = $null; textFmt = ''; bmpFmt = '' }
    }
    if (-not $isEnabled) {
        return @{ enabled = $false; status = 'ClipboardHistoryDisabled'; items = $null; textFmt = ''; bmpFmt = '' }
    }

    $histRes = Invoke-WinRtAsync ([Windows.ApplicationModel.DataTransfer.Clipboard]::GetHistoryItemsAsync()) ([Windows.ApplicationModel.DataTransfer.ClipboardHistoryItemsResult])
    if ($null -eq $histRes) {
        return @{ enabled = $true; status = 'Empty'; items = $null; textFmt = ''; bmpFmt = '' }
    }
    $statusStr = [string]$histRes.Status
    if ($statusStr -ne 'Success') {
        return @{
            enabled = ($statusStr -ne 'ClipboardHistoryDisabled')
            status = $statusStr
            items = $null
            textFmt = ''
            bmpFmt = ''
        }
    }
    return @{
        enabled = $true
        status = 'Success'
        items = $histRes.Items
        textFmt = [Windows.ApplicationModel.DataTransfer.StandardDataFormats]::Text
        bmpFmt = [Windows.ApplicationModel.DataTransfer.StandardDataFormats]::Bitmap
    }
}

function Read-WinRtClipboardItemText($content) {
    return (Invoke-WinRtAsync ($content.GetTextAsync()) ([string]))
}

function Get-WinRtClipboardHistory([int]$limit, [string]$saveDir, [string]$materializeId) {
    if ($limit -le 0) { $limit = 12 }
    if ($limit -gt 50) { $limit = 50 }
    $source = Get-WinRtClipboardHistorySource
    if ($null -eq $source -or -not [bool]$source.enabled) {
        return @{ enabled = $false; items = @(); materialized = $null }
    }
    if ([string]$source.status -ne 'Success') {
        return @{ enabled = $true; items = @(); materialized = $null }
    }

    $itemsOut = New-Object 'System.Collections.Generic.List[object]'
    $materialized = $null
    $wantMaterialize = -not [string]::IsNullOrWhiteSpace($materializeId)
    $textFmt = $source.textFmt
    $bmpFmt = $source.bmpFmt

    $allItems = $source.items
    if ($null -ne $allItems) {
        foreach ($entry in $allItems) {
            if ($itemsOut.Count -ge $limit -and (-not $wantMaterialize -or $null -ne $materialized)) {
                break
            }
            $itemId = if ($null -ne $entry.Id) { [string]$entry.Id } else { '' }
            $isTarget = $wantMaterialize -and $itemId -eq $materializeId
            if ($itemsOut.Count -ge $limit -and -not $isTarget) {
                continue
            }
            $tsMs = [int64]0
            try { $tsMs = [int64]$entry.Timestamp.ToUnixTimeMilliseconds() } catch {}
            $content = $entry.Content
            $kind = 'other'
            $preview = ''
            $fullText = $null
            $textTruncated = $false
            $hasText = $false
            $hasBmp = $false
            if ($null -ne $content) {
                try { $hasText = [bool]$content.Contains($textFmt) } catch {}
                try { $hasBmp = [bool]$content.Contains($bmpFmt) } catch {}
                if ($hasText) {
                    $rawText = $null
                    try {
                        $rawText = Read-WinRtClipboardItemText $content
                    } catch {
                        $rawText = $null
                    }
                    if ($null -ne $rawText) {
                        if (-not $hasBmp -or -not [string]::IsNullOrWhiteSpace($rawText)) {
                            $kind = 'text'
                            $preview = (Limit-ClipboardText $rawText 240).text
                        } elseif ($hasBmp) {
                            $kind = 'image'
                            $preview = '[Image]'
                        }
                        if ($isTarget) {
                            $limited = Limit-ClipboardText $rawText $MaxClipboardTextChars
                            $fullText = $limited.text
                            $textTruncated = [bool]$limited.truncated
                        }
                        $rawText = $null
                    } elseif ($hasBmp) {
                        $kind = 'image'
                        $preview = '[Image]'
                    }
                } elseif ($hasBmp) {
                    $kind = 'image'
                    $preview = '[Image]'
                }
            }

            if ($itemsOut.Count -lt $limit) {
                $itemsOut.Add(@{
                    id = $itemId
                    timestampMs = $tsMs
                    kind = $kind
                    preview = $preview
                })
            }

            if ($isTarget -and $null -eq $materialized) {
                if ($kind -eq 'text' -and $null -ne $fullText) {
                    $materialized = @{ id = $itemId; kind = 'text'; text = $fullText; truncated = $textTruncated }
                } elseif ($hasBmp -and $null -ne $content) {
                    $savedPath = Save-WinRtClipboardBitmap $content $saveDir
                    $materialized = @{ id = $itemId; kind = 'image'; path = $savedPath }
                } elseif ($hasText -and $null -ne $fullText) {
                    $materialized = @{ id = $itemId; kind = 'text'; text = $fullText; truncated = $textTruncated }
                }
            }
        }
    }

    return @{
        enabled = $true
        items = @($itemsOut.ToArray())
        materialized = $materialized
    }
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

function Write-JsonResponse($obj) {
    $json = $obj | ConvertTo-Json -Compress -Depth 6
    $ascii = [WinExplorerNative]::EscapeAsciiJson($json)
    [Console]::Out.WriteLine($ascii)
    [Console]::Out.Flush()
}

function Write-TerminalOpened($reqId, [string]$engine, [string]$wtMode = '') {
    $res = @{ id = $reqId; ok = $true; action = 'open_terminal'; engine = $engine }
    if ($wtMode) { $res.wtMode = $wtMode }
    Write-JsonResponse $res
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

$effectiveIdleTimeoutMs = if ($IdleTimeoutMs -gt 0) {
    $IdleTimeoutMs
} elseif ($ThumbWorker) {
    60000
} else {
    0
}

Write-JsonResponse @{ ready = $true; pid = $PID; mode = $(if ($ThumbWorker) { 'thumb' } else { 'shell' }) }
try { Invoke-NativeCacheCleanup $script:NativeCacheDir $script:NativeDllPath } catch {}

while ($true) {
    $line = $null
    if ($effectiveIdleTimeoutMs -gt 0) {
        $timedOut = $false
        $line = [WinExplorerNative]::ReadStdinLineWithTimeout($effectiveIdleTimeoutMs, [ref]$timedOut)
        if ($timedOut) {
            [Environment]::Exit(0)
        }
    } else {
        $line = [Console]::In.ReadLine()
    }
    if ($null -eq $line) { break }
    $trimmed = $line.Trim()
    if (-not $trimmed) { continue }

    $reqId = $null
    try {
        if ($trimmed.StartsWith('{')) {
            $reqJson = $trimmed
        } else {
            $reqJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($trimmed))
        }
        $req = $reqJson | ConvertFrom-Json
        $reqId = $req.id
        $action = [string]$req.action
        $target = if ($null -ne $req.path) { [string]$req.path } else { '' }

        if ($ThumbWorker -and $action -notin @('ping', 'make_image_thumb', 'list_dir_fast', 'is_cloud_placeholder', 'find_locking_processes', 'ocr_image')) {
            Write-JsonResponse @{ id = $reqId; ok = $false; error = "Action not supported in ThumbWorker mode: $action" }
            continue
        }

        if ($action -eq 'ping') {
            Write-JsonResponse @{ id = $reqId; ok = $true; action = 'ping'; compiled = $true; mode = $(if ($ThumbWorker) { 'thumb' } else { 'shell' }) }
            continue
        }

        if ($action -eq 'list_dir_fast') {
            if ([string]::IsNullOrWhiteSpace($target)) {
                throw 'No path provided for list_dir_fast'
            }
            $includeHidden = [bool]$req.includeHidden
            $maxEntries = if ($null -ne $req.maxEntries) { [int]$req.maxEntries } else { 0 }
            $jsonLine = [WinExplorerNative]::ListDirectoryFastResponseJson($reqId, $target, $includeHidden, $maxEntries)
            [Console]::Out.WriteLine($jsonLine)
            [Console]::Out.Flush()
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
            $knownFolders = @{
                desktop = [WinExplorerNative]::GetKnownFolderPath('desktop')
                downloads = [WinExplorerNative]::GetKnownFolderPath('downloads')
                documents = [WinExplorerNative]::GetKnownFolderPath('documents')
            }
            Write-JsonResponse @{ id = $reqId; ok = $true; action = 'get_drives'; drives = $drives; knownFolders = $knownFolders }
            continue
        }

        if ($action -eq 'reveal') {
            $rawList = Get-ReqPathList $req $target 'reveal'
            $maxReveal = 100
            $normList = New-Object 'System.Collections.Generic.List[string]'
            $seenReveal = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
            foreach ($itemPath in $rawList) {
                if ($normList.Count -ge $maxReveal) { break }
                try { $pFull = Convert-ToShellPath $itemPath }
                catch { continue }
                if ([string]::IsNullOrWhiteSpace($pFull)) { continue }
                if ($seenReveal.Add($pFull)) {
                    $normList.Add($pFull)
                }
            }
            if ($normList.Count -eq 0) {
                throw 'No paths provided for reveal'
            }

            if ($normList.Count -eq 1) {
                $full = $normList[0]
                $root = [WinExplorerNative]::GetPathRootSafe($full)
                $isDriveRoot = (-not [string]::IsNullOrEmpty($root)) -and ($full.TrimEnd('\').Equals($root.TrimEnd('\'), [System.StringComparison]::OrdinalIgnoreCase))

                if ($isDriveRoot) {
                    Open-ExplorerFolder $full
                    Write-JsonResponse @{ id = $reqId; ok = $true; action = 'reveal'; mode = 'root'; count = 1; paths = @($full) }
                    continue
                }

                $hr = [WinExplorerNative]::RevealItem($full)
                if ($hr -ne 0) {
                    throw ("SHOpenFolderAndSelectItems failed with HRESULT 0x{0:X8}" -f ($hr -band 0xFFFFFFFF))
                }
                $parentDir = [WinExplorerNative]::GetDirectoryNameSafe($full)
                if ($parentDir) {
                    Focus-ExplorerFolderWithRetry $parentDir | Out-Null
                }
                Write-JsonResponse @{ id = $reqId; ok = $true; action = 'reveal'; mode = 'sh_select'; count = 1; paths = @($full) }
                continue
            }

            $existingList = New-Object 'System.Collections.Generic.List[string]'
            foreach ($pFull in $normList) {
                if ([WinExplorerNative]::PathExists($pFull)) {
                    $existingList.Add($pFull)
                }
            }
            if ($existingList.Count -eq 0) {
                throw ('Path does not exist: ' + $normList[0])
            }

            $firstPath = $existingList[0]
            $firstRoot = [WinExplorerNative]::GetPathRootSafe($firstPath)
            $firstIsDriveRoot = (-not [string]::IsNullOrEmpty($firstRoot)) -and ($firstPath.TrimEnd('\').Equals($firstRoot.TrimEnd('\'), [System.StringComparison]::OrdinalIgnoreCase))
            if ($firstIsDriveRoot) {
                Open-ExplorerFolder $firstPath
                Write-JsonResponse @{ id = $reqId; ok = $true; action = 'reveal'; mode = 'root'; count = 1; paths = @($firstPath) }
                continue
            }

            $firstParent = [WinExplorerNative]::GetDirectoryNameSafe($firstPath)
            $firstParentNorm = Normalize-WinPath $firstParent
            $sameDirPaths = New-Object 'System.Collections.Generic.List[string]'
            foreach ($pFull in $existingList) {
                $pParent = [WinExplorerNative]::GetDirectoryNameSafe($pFull)
                if (-not [string]::IsNullOrEmpty($pParent) -and (Normalize-WinPath $pParent) -eq $firstParentNorm) {
                    $sameDirPaths.Add($pFull)
                }
            }
            if ($sameDirPaths.Count -gt 1) {
                $pathArr = $sameDirPaths.ToArray()
                $hr = [WinExplorerNative]::RevealItems($firstParent, $pathArr)
                if ($hr -ne 0) {
                    throw ("SHOpenFolderAndSelectItems failed with HRESULT 0x{0:X8}" -f ($hr -band 0xFFFFFFFF))
                }
                if ($firstParent) {
                    Focus-ExplorerFolderWithRetry $firstParent | Out-Null
                }
                Write-JsonResponse @{ id = $reqId; ok = $true; action = 'reveal'; mode = 'shell_multi'; count = $pathArr.Length; paths = @($pathArr) }
                continue
            }

            $singlePath = if ($sameDirPaths.Count -eq 1) { $sameDirPaths[0] } else { $firstPath }
            $hr = [WinExplorerNative]::RevealItem($singlePath)
            if ($hr -ne 0) {
                throw ("SHOpenFolderAndSelectItems failed with HRESULT 0x{0:X8}" -f ($hr -band 0xFFFFFFFF))
            }
            if ($firstParent) {
                Focus-ExplorerFolderWithRetry $firstParent | Out-Null
            }
            Write-JsonResponse @{ id = $reqId; ok = $true; action = 'reveal'; mode = 'sh_select'; count = 1; paths = @($singlePath) }
            continue
        }

        if ($action -eq 'open_folder') {
            $full = Convert-ToShellPath $target
            Open-ExplorerFolder $full
            Write-JsonResponse @{ id = $reqId; ok = $true; action = 'open_folder' }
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
                if ($rc -lt 0) {
                    throw ("ShellExecuteExW failed with HRESULT 0x{0:X8}" -f ($rc -band 0xFFFFFFFF))
                }
                throw ("ShellExecuteExW failed with code {0}" -f $rc)
            }
            Write-JsonResponse @{ id = $reqId; ok = $true; action = 'open'; mode = $openMode }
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
            Write-JsonResponse @{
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
            Write-JsonResponse @{
                id = $reqId
                ok = $true
                action = 'is_cloud_placeholder'
                isCloudPlaceholder = [bool]$isCloud
            }
            continue
        }

        if ($action -eq 'find_locking_processes') {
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
            $procList = @()
            if ($rawList.Count -gt 0) {
                $nativeProcs = [WinExplorerNative]::FindLockingProcesses($rawList.ToArray())
                foreach ($np in @($nativeProcs)) {
                    if ($null -eq $np) { continue }
                    $procList += @{
                        pid = [int]$np.pid
                        name = [string]$np.name
                        appType = [string]$np.appType
                    }
                }
            }
            Write-JsonResponse @{
                id = $reqId
                ok = $true
                action = 'find_locking_processes'
                processes = @($procList)
            }
            continue
        }

        if ($action -eq 'resolve_lnk') {
            $resolved = Resolve-LnkShortcut $target
            Write-JsonResponse @{
                id = $reqId
                ok = $true
                action = 'resolve_lnk'
                path = $resolved.path
                targetPath = $resolved.targetPath
                arguments = $resolved.arguments
                workingDirectory = $resolved.workingDirectory
                description = $resolved.description
                iconLocation = $resolved.iconLocation
            }
            continue
        }

        if ($action -eq 'make_shell_thumb') {
            $maxEdge = if ($null -ne $req.maxEdge) { [int]$req.maxEdge } else { 256 }
            $allowIconFallback = [bool]$req.allowIconFallback
            $thumb = [WinExplorerNative]::MakeShellThumbnailPng($target, $maxEdge, $allowIconFallback)
            Write-JsonResponse @{
                id = $reqId
                ok = $true
                action = 'make_shell_thumb'
                dataUrl = $thumb.dataUrl
                width = [int]$thumb.width
                height = [int]$thumb.height
            }
            continue
        }

        if ($action -eq 'ocr_image') {
            $ocr = Invoke-OcrImageFile $target
            Write-JsonResponse @{
                id = $reqId
                ok = $true
                action = 'ocr_image'
                text = $ocr.text
                language = $ocr.language
                lineCount = [int]$ocr.lineCount
            }
            continue
        }

        if ($action -eq 'get_clipboard_seq') {
            $seq = [int64][WinExplorerNative]::GetClipboardSequenceNumber()
            Write-JsonResponse @{
                id = $reqId
                ok = $true
                action = 'get_clipboard_seq'
                seq = $seq
            }
            continue
        }

        if ($action -eq 'launch_uri') {
            $uri = if ($null -ne $req.uri) { ([string]$req.uri).Trim() } else { '' }
            if (
                [string]::IsNullOrWhiteSpace($uri) -or
                -not $uri.StartsWith('ms-screenclip:', [System.StringComparison]::OrdinalIgnoreCase) -or
                $uri.IndexOfAny([char[]]@("`r", "`n", [char]0)) -ge 0
            ) {
                throw 'Unsupported URI scheme for launch_uri'
            }
            [WinExplorerNative]::AllowSetForegroundWindow([WinExplorerNative]::ASFW_ANY) | Out-Null
            $rc = Invoke-ShellOpen $uri $null $null
            if ($rc -le 32) {
                if ($rc -lt 0) {
                    throw ("ShellExecuteExW failed with HRESULT 0x{0:X8}" -f ($rc -band 0xFFFFFFFF))
                }
                throw ("ShellExecuteExW failed with code {0}" -f $rc)
            }
            Write-JsonResponse @{
                id = $reqId
                ok = $true
                action = 'launch_uri'
                uri = $uri
            }
            continue
        }

        if ($action -eq 'get_clipboard_history') {
            $limit = if ($null -ne $req.limit) { [int]$req.limit } else { 12 }
            $saveDir = if ($null -ne $req.saveDir) { [string]$req.saveDir } else { '' }
            $materializeId = if ($null -ne $req.materializeId) { [string]$req.materializeId } else { '' }
            $hist = Get-WinRtClipboardHistory $limit $saveDir $materializeId
            Write-JsonResponse @{
                id = $reqId
                ok = $true
                action = 'get_clipboard_history'
                enabled = [bool]$hist.enabled
                items = @($hist.items)
                materialized = $hist.materialized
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
                Write-JsonResponse @{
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
            Write-JsonResponse @{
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
            $isCut = [bool]$req.cut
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
            [WinExplorerNative]::WriteClipboardDropFiles($pathArr, $isCut)
            $effLabel = if ($isCut) { 'move' } else { 'copy' }
            Write-JsonResponse @{ id = $reqId; ok = $true; action = 'copy_file'; count = $pathArr.Length; skipped = $skipped; paths = @($pathArr); effect = $effLabel }
            continue
        }

        if ($action -eq 'transfer_items') {
            $rawList = Get-ReqPathList $req $target 'transfer_items'
            $destDirRaw = if ($null -ne $req.destDir) { [string]$req.destDir } else { '' }
            if ([string]::IsNullOrWhiteSpace($destDirRaw)) { throw 'Missing destDir for transfer_items' }
            $destDir = Convert-ToShellPath $destDirRaw
            if (-not [WinExplorerNative]::DirectoryExists($destDir)) { throw ('Destination directory does not exist: ' + $destDir) }
            $modeStr = if ($null -ne $req.mode -and [string]$req.mode -eq 'move') { 'move' } else { 'copy' }
            $isMove = ($modeStr -eq 'move')
            $renameOnCollision = if ($null -ne $req.renameOnCollision) { [bool]$req.renameOnCollision } else { $true }
            $sources = New-Object 'System.Collections.Generic.List[string]'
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
                $sources.Add($full)
            }
            if ($sources.Count -eq 0) { throw ('Path does not exist: ' + $rawList[0]) }
            $createdArr = $null
            $transferredCount = 0
            $failedPath = $null
            $aborted = $false
            $hr = [WinExplorerNative]::TransferItems($sources.ToArray(), $destDir, $isMove, $renameOnCollision, [ref]$createdArr, [ref]$transferredCount, [ref]$failedPath, [ref]$aborted)
            if ($hr -lt 0 -or $aborted) {
                $hexHr = ('0x{0:X8}' -f ($hr -band 0xFFFFFFFF))
                $detail = if ($failedPath) { (' (' + $failedPath + ')') } else { '' }
                if ($hr -eq -2147024809) {
                    throw ('Cannot copy or move a folder into itself' + $detail)
                }
                throw ('IFileOperation transfer failed with HRESULT ' + $hexHr + $detail)
            }
            $createdList = if ($null -ne $createdArr) { @($createdArr) } else { @() }
            Write-JsonResponse @{
                id = $reqId
                ok = $true
                action = 'transfer_items'
                mode = $modeStr
                count = $transferredCount
                createdPaths = $createdList
                skipped = $skipped
            }
            continue
        }

        if ($action -eq 'show_properties') {
            if ([string]::IsNullOrWhiteSpace($target)) { throw 'Missing path for show_properties' }
            $full = Convert-ToShellPath $target
            if (-not [WinExplorerNative]::PathExists($full)) { throw ('Path does not exist: ' + $full) }
            [WinExplorerNative]::ShowProperties($full)
            Write-JsonResponse @{ id = $reqId; ok = $true; action = 'show_properties'; path = $full }
            continue
        }

        if ($action -eq 'create_zip') {
            $rawList = Get-ReqPathList $req $target 'create_zip'
            $destZipRaw = if ($null -ne $req.destZip) { [string]$req.destZip } else { '' }
            if ([string]::IsNullOrWhiteSpace($destZipRaw)) { throw 'Missing destZip for create_zip' }
            $destZip = Convert-ToShellPath $destZipRaw
            $destParent = [System.IO.Path]::GetDirectoryName($destZip)
            if ([string]::IsNullOrWhiteSpace($destParent) -or -not [WinExplorerNative]::DirectoryExists($destParent)) {
                throw ('Destination directory does not exist: ' + $destParent)
            }
            if ([WinExplorerNative]::PathExists($destZip)) {
                throw ('Destination archive already exists: ' + $destZip)
            }
            Add-Type -AssemblyName System.IO.Compression
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            $tmpZip = [System.IO.Path]::Combine($destParent, ('.win-explorer-' + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.zip.tmp'))
            $maxZipEntries = 5000
            $maxZipBytes = [int64](500 * 1024 * 1024)
            $entryCount = 0
            $skippedCloudCount = 0
            $totalInputBytes = [int64]0
            $usedNames = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
            $archive = $null
            try {
                $archive = [System.IO.Compression.ZipFile]::Open($tmpZip, [System.IO.Compression.ZipArchiveMode]::Create)
                foreach ($itemPath in $rawList) {
                    $full = Convert-ToShellPath $itemPath
                    if ([string]::IsNullOrWhiteSpace($full) -or -not [WinExplorerNative]::PathExists($full)) { continue }
                    if ([string]::Equals($full, $destZip, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
                    if ([WinExplorerNative]::IsSymlinkOrMountPoint($full)) { continue }
                    if ([WinExplorerNative]::IsCloudPlaceholder($full)) {
                        $skippedCloudCount++
                        continue
                    }
                    $baseName = [System.IO.Path]::GetFileName($full.TrimEnd('\', '/'))
                    if ([string]::IsNullOrWhiteSpace($baseName)) { continue }
                    if ([WinExplorerNative]::DirectoryExists($full)) {
                        $stack = New-Object 'System.Collections.Generic.Stack[object]'
                        $stack.Push(@{ dir = $full; rel = $baseName })
                        while ($stack.Count -gt 0) {
                            $frame = $stack.Pop()
                            $curDir = [string]$frame.dir
                            $curRel = [string]$frame.rel
                            $children = @([WinExplorerNative]::ListDirectoryFast($curDir, $true, 0))
                            $addedAnyChild = $false
                            foreach ($child in $children) {
                                if ($child.isSymlink) { continue }
                                if ($child.isCloudPlaceholder) {
                                    $skippedCloudCount++
                                    continue
                                }
                                $childFull = [System.IO.Path]::Combine($curDir, $child.name)
                                if ([string]::Equals($childFull, $destZip, [System.StringComparison]::OrdinalIgnoreCase) -or [string]::Equals($childFull, $tmpZip, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
                                $addedAnyChild = $true
                                $childRel = $curRel + '/' + $child.name
                                if ($child.isDirectory) {
                                    $stack.Push(@{ dir = $childFull; rel = $childRel })
                                } else {
                                    $normEntry = $childRel.Replace('\', '/')
                                    if ($usedNames.Add($normEntry)) {
                                        $entryCount++
                                        if ($entryCount -gt $maxZipEntries) { throw 'Archive exceeds maximum entry count (5000)' }
                                        $totalInputBytes += [int64]$child.size
                                        if ($totalInputBytes -gt $maxZipBytes) { throw 'Archive input exceeds 500 MB safety limit' }
                                        [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $childFull, $normEntry, [System.IO.Compression.CompressionLevel]::Optimal)
                                    }
                                }
                            }
                            if (-not $addedAnyChild) {
                                $dirEntryName = ($curRel.Replace('\', '/').TrimEnd('/') + '/')
                                if ($usedNames.Add($dirEntryName)) {
                                    $entryCount++
                                    if ($entryCount -gt $maxZipEntries) { throw 'Archive exceeds maximum entry count (5000)' }
                                    [void]$archive.CreateEntry($dirEntryName)
                                }
                            }
                        }
                    } else {
                        $fi = New-Object System.IO.FileInfo($full)
                        $entryCount++
                        if ($entryCount -gt $maxZipEntries) { throw 'Archive exceeds maximum entry count (5000)' }
                        $totalInputBytes += [int64]$fi.Length
                        if ($totalInputBytes -gt $maxZipBytes) { throw 'Archive input exceeds 500 MB safety limit' }
                        $normEntry = $baseName
                        $dupIdx = 2
                        while (-not $usedNames.Add($normEntry)) {
                            $stem = [System.IO.Path]::GetFileNameWithoutExtension($baseName)
                            $extPart = [System.IO.Path]::GetExtension($baseName)
                            $normEntry = $stem + ' (' + $dupIdx + ')' + $extPart
                            $dupIdx++
                        }
                        [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $full, $normEntry, [System.IO.Compression.CompressionLevel]::Optimal)
                    }
                }
                if ($entryCount -eq 0 -and $skippedCloudCount -gt 0) {
                    throw 'CLOUD_PLACEHOLDER: Selected items are OneDrive cloud-only placeholders'
                }
                if ($entryCount -eq 0) { throw 'No files found to archive' }
                $archive.Dispose()
                $archive = $null
                [System.IO.File]::Move($tmpZip, $destZip)
                $outInfo = New-Object System.IO.FileInfo($destZip)
                Write-JsonResponse @{
                    id = $reqId
                    ok = $true
                    action = 'create_zip'
                    path = $destZip
                    entryCount = $entryCount
                    skippedCloud = $skippedCloudCount
                    bytes = [int64]$outInfo.Length
                }
            } catch {
                if ($null -ne $archive) { try { $archive.Dispose() } catch {} }
                if ([System.IO.File]::Exists($tmpZip)) { try { [System.IO.File]::Delete($tmpZip) } catch {} }
                throw
            }
            continue
        }

        if ($action -eq 'copy_image') {
            $imgMeta = Copy-ImageFileToClipboard $target
            Write-JsonResponse @{
                id = $reqId
                ok = $true
                action = 'copy_image'
                path = $imgMeta.path
                width = $imgMeta.width
                height = $imgMeta.height
                bytes = $imgMeta.bytes
                formats = $imgMeta.formats
            }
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
            Write-JsonResponse @{ id = $reqId; ok = $true; action = 'copy_text' }
            continue
        }

        if ($action -eq 'get_clipboard_files') {
            $imageDir = if ($null -ne $req.imageDir) { [string]$req.imageDir } else { '' }
            $preferText = [bool]$req.preferText
            $imageNameStyle = if ($null -ne $req.imageNameStyle -and [string]$req.imageNameStyle -eq 'timestamp') { 'timestamp' } else { 'hash' }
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
                $result.dropEffect = if ($snapshot.dropEffect -eq 'move') { 'move' } else { 'copy' }
            } elseif ($snapshot.kind -eq 'png_bytes' -and $null -ne $snapshot.bytes) {
                $pngBytes = [byte[]]$snapshot.bytes
                if ($pngBytes.Length -gt $MaxClipboardImageBytes) { throw 'Clipboard image exceeds 32 MB limit' }
                $outFile = Save-ClipboardPngBytes $imageDir $pngBytes $imageNameStyle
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
                    $outFile = Save-ClipboardPngBytes $imageDir $pngBytes $imageNameStyle
                    $result.kind = 'image'
                    $result.paths = @($outFile)
                } finally {
                    if ($null -ne $pngMs) { $pngMs.Dispose() }
                    $img.Dispose()
                }
            } elseif ($snapshot.kind -eq 'text') {
                $limitedText = Limit-ClipboardText $snapshot.text $MaxClipboardTextChars
                $result.kind = 'text'
                $result.truncated = [bool]$limitedText.truncated
                $result.text = $limitedText.text
            }
            Write-JsonResponse $result
            continue
        }

        Write-JsonResponse @{ id = $reqId; ok = $false; error = "Unknown action: $action" }
    } catch {
        $errMsg = $_.Exception.Message
        if ($null -ne $_.Exception.InnerException -and $null -ne $_.Exception.InnerException.Message) {
            $innerMsg = $_.Exception.InnerException.Message
            if ($innerMsg.StartsWith('CLOUD_PLACEHOLDER:') -or $innerMsg -eq 'NO_SHELL_THUMB' -or $innerMsg.StartsWith('OCR_UNAVAILABLE:')) {
                $errMsg = $innerMsg
            }
        }
        Write-JsonResponse @{ id = $reqId; ok = $false; error = $errMsg }
    }
}

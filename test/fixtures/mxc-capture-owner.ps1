# Diagnostic only. The caller has checked the two regular files under its own
# canonical capture root. Restart Manager may return no holders even for a live file.
$ErrorActionPreference = 'Stop'
try {
    [Console]::Error.WriteLine('ocx native-input')
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    if ($request.mode -in @('identities','leaf-holder')) {
        if ($request.pids.Count -gt 32) { exit 1 }
        $owners = @(
            foreach ($id in $request.pids) {
                if ([int]$id -le 0) { continue }
                $known = $null
                try {
                    $known = [Diagnostics.Process]::GetProcessById([int]$id)
                    [ordered]@{ pid = $known.Id; born = [string]$known.StartTime.ToUniversalTime().ToFileTimeUtc() }
                } catch {
                    # This exact known child may already have exited.
                } finally {
                    if ($null -ne $known) { $known.Dispose() }
                }
            }
        )
        if ($request.mode -eq 'identities') {
            [Console]::WriteLine((ConvertTo-Json -InputObject $owners -Compress))
            exit 0
        }
        $known = $owners
    }

    if ($request.mode -notin @('holders','leaf-holder') -or $request.files.Count -ne 2) { exit 1 }
    $db, $journal = $request.files
    if (![IO.Path]::IsPathFullyQualified($db) -or [IO.Path]::GetFileName($db) -cne 'owner.sqlite' -or
        $journal -cne ($db + '-journal')) { exit 1 }

    [Console]::Error.WriteLine('ocx native-compile')
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CaptureOwnerQuery {
    [StructLayout(LayoutKind.Sequential)]
    public struct ProcessKey {
        public uint Pid;
        public uint Low;
        public uint High;
        public ulong Birth { get { return ((ulong)High << 32) | Low; } }
    }
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    private struct ProcessInfo {
        public ProcessKey Process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string Application;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string Service;
        public int ApplicationType;
        public uint Status, Session;
        public int Restartable;
    }
    [DllImport("rstrtmgr", CharSet=CharSet.Unicode)]
    private static extern int RmStartSession(out uint handle, uint flags, StringBuilder key);
    [DllImport("rstrtmgr", CharSet=CharSet.Unicode)]
    private static extern int RmRegisterResources(uint handle, uint nFiles,
        [In, MarshalAs(UnmanagedType.LPArray, ArraySubType=UnmanagedType.LPWStr)] string[] files,
        uint nApplications, IntPtr applications, uint nServices, IntPtr services);
    [DllImport("rstrtmgr", CharSet=CharSet.Unicode)]
    private static extern int RmGetList(uint handle, out uint needed, ref uint count,
        [In, Out] ProcessInfo[] processes, out uint reasons);
    [DllImport("rstrtmgr")]
    private static extern int RmEndSession(uint handle);
    public static ProcessKey[] List(string[] files) {
        uint session;
        Console.Error.WriteLine("ocx rm-start");
        if (RmStartSession(out session, 0, new StringBuilder(33)) != 0)
            throw new InvalidOperationException();
        bool listed = false;
        try {
            Console.Error.WriteLine("ocx rm-register");
            if (RmRegisterResources(session, (uint)files.Length, files, 0, IntPtr.Zero, 0, IntPtr.Zero) != 0)
                throw new InvalidOperationException();
            var processes = new ProcessInfo[64];
            uint count = (uint)processes.Length, needed, reasons;
            Console.Error.WriteLine("ocx rm-list");
            if (RmGetList(session, out needed, ref count, processes, out reasons) != 0 || count > 64)
                throw new InvalidOperationException();
            var keys = new ProcessKey[count];
            for (int i=0; i < count; i++) keys[i] = processes[i].Process;
            listed = true;
            return keys;
        } finally {
            if (listed) Console.Error.WriteLine("ocx rm-end");
            if (RmEndSession(session) != 0) throw new InvalidOperationException();
        }
    }
}
'@
    $files = [string[]]@($db, $journal)
    if ($request.mode -eq 'leaf-holder') {
        if ($request.leaf -ceq 'database') { $files = [string[]]@($db) }
        elseif ($request.leaf -ceq 'journal') { $files = [string[]]@($journal) }
        else { exit 1 }
    }
    $owners = @(foreach ($processKey in [CaptureOwnerQuery]::List($files)) {
        [ordered]@{ pid = $processKey.Pid; born = [string]$processKey.Birth }
    })
    if ($request.mode -eq 'leaf-holder') {
        [Console]::Error.WriteLine('ocx native-exit')
        [Console]::WriteLine((ConvertTo-Json -InputObject @{known=$known; holders=$owners} -Depth 4 -Compress))
    } else {
        [Console]::WriteLine((ConvertTo-Json -InputObject $owners -Compress))
    }
} catch {
    # Fixed unavailable result; resource paths and native exceptions stay private.
    exit 1
}

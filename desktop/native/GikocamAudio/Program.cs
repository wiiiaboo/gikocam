// gikocam-audio: audio capture helper for the Gikocam Desktop mixer.
//
//   gikocam-audio list
//       One JSON object per line for every program with an audio session:
//       {"pid":1234,"name":"Spotify","title":"Spotify Premium","active":true}
//   gikocam-audio capture <pid> include|exclude
//       Captures the audio of process <pid> and its children ("include"), or of
//       everything except them ("exclude"), using Windows' process loopback
//       (Windows 10 2004+). Writes raw 32-bit float, 48 kHz, stereo,
//       interleaved PCM to stdout until killed. Messages go to stderr.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class Program
{
    static int Main(string[] args)
    {
        try
        {
            if (args.Length >= 1 && args[0] == "list") { Sessions.List(); return 0; }
            if (args.Length >= 3 && args[0] == "capture" && uint.TryParse(args[1], out var pid))
                return Capture.Run(pid, args[2] == "exclude");
            Console.Error.WriteLine("usage: gikocam-audio list | capture <pid> include|exclude");
            return 2;
        }
        catch (Exception e)
        {
            Console.Error.WriteLine("error: " + e.Message);
            return 1;
        }
    }
}

// ------------------------------------------------------------------ list programs with audio
static class Sessions
{
    public static void List()
    {
        var seen = new Dictionary<uint, bool>(); // pid -> active
        var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
        enumerator.EnumAudioEndpoints(EDataFlow.Render, DeviceState.Active, out var devices);
        devices.GetCount(out var count);
        for (uint i = 0; i < count; i++)
        {
            devices.Item(i, out var device);
            var iid = typeof(IAudioSessionManager2).GUID;
            device.Activate(ref iid, 23 /* CLSCTX_ALL */, IntPtr.Zero, out var o);
            var mgr = (IAudioSessionManager2)o;
            mgr.GetSessionEnumerator(out var sessions);
            sessions.GetCount(out var n);
            for (int j = 0; j < n; j++)
            {
                sessions.GetSession(j, out var s);
                s.GetProcessId(out var pid);
                s.GetState(out var state);
                if (pid == 0) continue; // system sounds
                seen[pid] = (seen.TryGetValue(pid, out var a) && a) || state == 1;
            }
        }
        var parents = ParentMap();
        var sb = new StringBuilder();
        foreach (var (pid, active) in seen)
        {
            // The app's top process (e.g. chrome.exe's browser process rather than its
            // audio service): capturing that tree keeps working if the child restarts.
            uint root = pid;
            for (int guard = 0; guard < 16; guard++)
            {
                if (!parents.TryGetValue(root, out var parent) || parent.Item1 == 0 ||
                    !parents.TryGetValue(parent.Item1, out var pp) || pp.Item2 != parents[pid].Item2) break;
                root = parent.Item1;
            }
            string name = "", title = "";
            try
            {
                using var p = Process.GetProcessById((int)pid);
                name = p.ProcessName;
                title = p.MainWindowTitle;
                // Helper processes (e.g. Spotify's audio process) have no window; use the app's.
                if (string.IsNullOrEmpty(title))
                    foreach (var q in Process.GetProcessesByName(name))
                        using (q) if (!string.IsNullOrEmpty(q.MainWindowTitle)) { title = q.MainWindowTitle; break; }
            }
            catch { continue; } // exited
            sb.Append("{\"pid\":").Append(pid).Append(",\"root\":").Append(root)
              .Append(",\"name\":\"").Append(Json(name))
              .Append("\",\"title\":\"").Append(Json(title))
              .Append("\",\"active\":").Append(active ? "true" : "false").Append("}\n");
        }
        Console.Out.Write(sb.ToString());
    }

    // pid -> (parent pid, exe name), from a Toolhelp snapshot.
    static Dictionary<uint, (uint, string)> ParentMap()
    {
        var map = new Dictionary<uint, (uint, string)>();
        var snap = CreateToolhelp32Snapshot(0x2 /* TH32CS_SNAPPROCESS */, 0);
        if (snap == (IntPtr)(-1)) return map;
        try
        {
            var e = new PROCESSENTRY32W { dwSize = (uint)Marshal.SizeOf<PROCESSENTRY32W>() };
            for (bool ok = Process32FirstW(snap, ref e); ok; ok = Process32NextW(snap, ref e))
                map[e.th32ProcessID] = (e.th32ParentProcessID, e.szExeFile.ToLowerInvariant());
        }
        finally { CloseHandle(snap); }
        return map;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct PROCESSENTRY32W
    {
        public uint dwSize, cntUsage, th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID, cntThreads, th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
    }
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32W e);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32W e);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

    static string Json(string s)
    {
        var b = new StringBuilder();
        foreach (var c in s)
        {
            if (c == '"' || c == '\\') b.Append('\\').Append(c);
            else if (c < 0x20) b.Append("\\u").Append(((int)c).ToString("x4"));
            else b.Append(c);
        }
        return b.ToString();
    }
}

// ------------------------------------------------------------------ process loopback capture
static class Capture
{
    const uint LOOPBACK = 0x00020000, EVENTCALLBACK = 0x00040000, AUTOCONVERTPCM = 0x80000000, SRC_DEFAULT_QUALITY = 0x08000000;
    const uint BUFFER_SILENT = 0x2;
    const int RATE = 48000, CHANNELS = 2;

    public static unsafe int Run(uint pid, bool exclude)
    {
        var client = Activate(pid, exclude);

        // 32-bit float, 48 kHz, stereo. Process loopback has no mix format of its
        // own; AUTOCONVERTPCM makes Windows convert to whatever we ask for.
        var fmt = Marshal.AllocHGlobal(18);
        try
        {
            Marshal.WriteInt16(fmt, 0, 3);                         // WAVE_FORMAT_IEEE_FLOAT
            Marshal.WriteInt16(fmt, 2, CHANNELS);
            Marshal.WriteInt32(fmt, 4, RATE);
            Marshal.WriteInt32(fmt, 8, RATE * CHANNELS * 4);
            Marshal.WriteInt16(fmt, 12, CHANNELS * 4);            // block align
            Marshal.WriteInt16(fmt, 14, 32);
            Marshal.WriteInt16(fmt, 16, 0);
            client.Initialize(0 /* shared */, LOOPBACK | EVENTCALLBACK | AUTOCONVERTPCM | SRC_DEFAULT_QUALITY,
                200_000 /* 20 ms */, 0, fmt, IntPtr.Zero);
        }
        finally { Marshal.FreeHGlobal(fmt); }

        using var ready = new AutoResetEvent(false);
        client.SetEventHandle(ready.SafeWaitHandle.DangerousGetHandle());
        var iid = typeof(IAudioCaptureClient).GUID;
        client.GetService(ref iid, out var o);
        var capture = (IAudioCaptureClient)o;

        using var stdout = Console.OpenStandardOutput();
        var buf = new byte[RATE * CHANNELS * 4]; // up to 1 s per packet
        client.Start();
        Console.Error.WriteLine("capturing " + (exclude ? "everything except " : "") + "pid " + pid);
        while (true)
        {
            ready.WaitOne(100);
            while (true)
            {
                capture.GetNextPacketSize(out var frames);
                if (frames == 0) break;
                capture.GetBuffer(out var data, out frames, out var flags, out _, out _);
                int bytes = (int)frames * CHANNELS * 4;
                if (bytes > buf.Length) buf = new byte[bytes];
                if ((flags & BUFFER_SILENT) != 0) Array.Clear(buf, 0, bytes);
                else Marshal.Copy(data, buf, 0, bytes);
                capture.ReleaseBuffer(frames);
                try { stdout.Write(buf, 0, bytes); stdout.Flush(); }
                catch (IOException) { return 0; } // Gikocam closed the pipe
            }
        }
    }

    static IAudioClient Activate(uint pid, bool exclude)
    {
        // AUDIOCLIENT_ACTIVATION_PARAMS { ActivationType = PROCESS_LOOPBACK, { TargetProcessId, ProcessLoopbackMode } }
        var p = Marshal.AllocHGlobal(12);
        Marshal.WriteInt32(p, 0, 1);
        Marshal.WriteInt32(p, 4, (int)pid);
        Marshal.WriteInt32(p, 8, exclude ? 1 : 0);
        // PROPVARIANT holding a BLOB that points at it.
        var pv = Marshal.AllocHGlobal(24);
        for (int i = 0; i < 24; i++) Marshal.WriteByte(pv, i, 0);
        Marshal.WriteInt16(pv, 0, 65);         // VT_BLOB
        Marshal.WriteInt32(pv, 8, 12);         // cbSize
        Marshal.WriteIntPtr(pv, 16, p);        // pBlobData
        try
        {
            var handler = new ActivationHandler();
            ActivateAudioInterfaceAsync("VAD\\Process_Loopback", typeof(IAudioClient).GUID, pv, handler, out _);
            if (!handler.Done.WaitOne(5000)) throw new Exception("audio activation timed out");
            handler.Operation.GetActivateResult(out var hr, out var obj);
            if (hr != 0) throw new Exception("audio activation failed: 0x" + hr.ToString("x8"));
            return (IAudioClient)obj;
        }
        finally { Marshal.FreeHGlobal(pv); Marshal.FreeHGlobal(p); }
    }

    [DllImport("Mmdevapi.dll", ExactSpelling = true, PreserveSig = false)]
    static extern void ActivateAudioInterfaceAsync([MarshalAs(UnmanagedType.LPWStr)] string deviceInterfacePath,
        [MarshalAs(UnmanagedType.LPStruct)] Guid riid, IntPtr activationParams,
        IActivateAudioInterfaceCompletionHandler completionHandler, out IActivateAudioInterfaceAsyncOperation operation);

    [ComVisible(true)]
    [ClassInterface(ClassInterfaceType.None)]
    sealed class ActivationHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject
    {
        public readonly ManualResetEvent Done = new(false);
        public IActivateAudioInterfaceAsyncOperation Operation;
        public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation op) { Operation = op; Done.Set(); }
    }
}

// ------------------------------------------------------------------ COM interfaces
enum EDataFlow { Render = 0, Capture = 1, All = 2 }
static class DeviceState { public const uint Active = 1; }

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
class MMDeviceEnumeratorCom { }

[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator
{
    void EnumAudioEndpoints(EDataFlow dataFlow, uint stateMask, out IMMDeviceCollection devices);
    // (remaining methods unused)
}

[ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceCollection
{
    void GetCount(out uint count);
    void Item(uint index, out IMMDevice device);
}

[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice
{
    void Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
}

[ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionManager2
{
    void GetAudioSessionControl(IntPtr sessionGuid, uint flags, out IntPtr control);   // IAudioSessionManager
    void GetSimpleAudioVolume(IntPtr sessionGuid, uint flags, out IntPtr volume);
    void GetSessionEnumerator(out IAudioSessionEnumerator sessions);
}

[ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionEnumerator
{
    void GetCount(out int count);
    void GetSession(int index, out IAudioSessionControl2 session);
}

[ComImport, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionControl2
{
    void GetState(out int state);                                                  // IAudioSessionControl
    void GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string name);
    void SetDisplayName(IntPtr name, IntPtr eventContext);
    void GetIconPath(IntPtr path);
    void SetIconPath(IntPtr path, IntPtr eventContext);
    void GetGroupingParam(IntPtr param);
    void SetGroupingParam(IntPtr param, IntPtr eventContext);
    void RegisterAudioSessionNotification(IntPtr notifications);
    void UnregisterAudioSessionNotification(IntPtr notifications);
    void GetSessionIdentifier(IntPtr id);                                          // IAudioSessionControl2
    void GetSessionInstanceIdentifier(IntPtr id);
    void GetProcessId(out uint pid);
}

[ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioClient
{
    void Initialize(int shareMode, uint streamFlags, long bufferDuration, long periodicity, IntPtr format, IntPtr sessionGuid);
    void GetBufferSize(out uint frames);
    void GetStreamLatency(out long latency);
    void GetCurrentPadding(out uint frames);
    void IsFormatSupported(int shareMode, IntPtr format, out IntPtr closest);
    void GetMixFormat(out IntPtr format);
    void GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
    void Start();
    void Stop();
    void Reset();
    void SetEventHandle(IntPtr handle);
    void GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
}

[ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioCaptureClient
{
    void GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong devicePosition, out ulong qpcPosition);
    void ReleaseBuffer(uint frames);
    void GetNextPacketSize(out uint frames);
}

[ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IActivateAudioInterfaceCompletionHandler
{
    void ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation);
}

[ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IActivateAudioInterfaceAsyncOperation
{
    void GetActivateResult(out int activateResult, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
}

[ComImport, Guid("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAgileObject { }

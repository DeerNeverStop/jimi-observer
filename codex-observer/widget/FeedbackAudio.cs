using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

namespace CodexObserver
{
    // Windows mixes independent waveOut voices. Keeping the release in a separate voice
    // preserves both the tail of the press and other overlapping taps.
    public sealed class FeedbackAudio : IDisposable
    {
        [StructLayout(LayoutKind.Sequential, Pack=2)]
        private struct Format { public ushort Tag, Channels; public uint Rate, BytesPerSecond; public ushort Align, Bits, Extra; }
        [StructLayout(LayoutKind.Sequential)]
        private struct Header { public IntPtr Data; public uint Size, Recorded; public IntPtr User; public uint Flags, Loops; public IntPtr Next, Reserved; }
        [DllImport("winmm.dll")] private static extern uint waveOutOpen(out IntPtr device, uint id, ref Format format, IntPtr callback, IntPtr instance, uint flags);
        [DllImport("winmm.dll")] private static extern uint waveOutPrepareHeader(IntPtr device,IntPtr header,int size);
        [DllImport("winmm.dll")] private static extern uint waveOutWrite(IntPtr device,IntPtr header,int size);
        [DllImport("winmm.dll")] private static extern uint waveOutReset(IntPtr device);
        [DllImport("winmm.dll")] private static extern uint waveOutUnprepareHeader(IntPtr device,IntPtr header,int size);
        [DllImport("winmm.dll")] private static extern uint waveOutClose(IntPtr device);

        private sealed class Wave
        {
            public Format Format;
            public byte[] Samples;

            public static Wave Load(string file)
            {
                using (var stream = File.OpenRead(file))
                using (var input = new BinaryReader(stream))
                {
                    if (input.ReadUInt32()!=0x46464952) throw new InvalidDataException();
                    input.ReadUInt32();
                    if (input.ReadUInt32()!=0x45564157) throw new InvalidDataException();
                    var wave = new Wave();
                    while (stream.Position+8 <= stream.Length)
                    {
                        uint id=input.ReadUInt32(), len=input.ReadUInt32();
                        long next=stream.Position+len;
                        if (next>stream.Length) throw new InvalidDataException();
                        if (id==0x20746d66 && len>=16) {
                            wave.Format.Tag=input.ReadUInt16(); wave.Format.Channels=input.ReadUInt16();
                            wave.Format.Rate=input.ReadUInt32(); wave.Format.BytesPerSecond=input.ReadUInt32();
                            wave.Format.Align=input.ReadUInt16(); wave.Format.Bits=input.ReadUInt16();
                        } else if (id==0x61746164 && len>0 && len<=64*1024*1024) wave.Samples=input.ReadBytes((int)len);
                        stream.Position=next+(len&1);
                    }
                    if (wave.Samples==null || wave.Format.Tag!=1 || wave.Format.Bits!=16 || wave.Format.Channels<1 ||
                        wave.Format.Channels>2 || wave.Format.Rate<1000 || wave.Format.Rate>192000 ||
                        wave.Format.Align!=2*wave.Format.Channels || wave.Format.BytesPerSecond!=wave.Format.Rate*wave.Format.Align ||
                        wave.Samples.Length%wave.Format.Align!=0) throw new InvalidDataException();
                    return wave;
                }
            }
            public byte[] Render(double volume,double leadMs)
            {
                int offset=checked((int)Math.Round(leadMs*Format.Rate/1000)*Format.Align);
                var output=new byte[Samples.Length+offset];
                for (int i=0;i<Samples.Length;i+=2) {
                    short original=(short)(Samples[i]|(Samples[i+1]<<8));
                    short scaled=(short)Math.Round(original*volume);
                    output[offset+i]=(byte)scaled; output[offset+i+1]=(byte)(scaled>>8);
                }
                return output;
            }
        }
        private readonly Dictionary<string,Wave> bank=new Dictionary<string,Wave>(StringComparer.OrdinalIgnoreCase);
        private readonly List<CancellationTokenSource> voices=new List<CancellationTokenSource>();
        private bool disposed;

        public FeedbackAudio(string directory)
        {
            if (Directory.Exists(directory)) foreach (string file in Directory.GetFiles(directory,"*.wav")) {
                try { bank[file]=Wave.Load(file); } catch (IOException) {} catch (InvalidDataException) {}
            }
        }
        public double DurationMs(string file)
        {
            Wave w;
            return bank.TryGetValue(file,out w) ? w.Samples.Length*1000.0/w.Format.BytesPerSecond : 0;
        }
        // Also used offline to verify gain, scheduling, and output bytes without touching the user's mixer.
        public byte[] Render(string file,double volume,double leadMs) { return bank[file].Render(volume,leadMs); }
        public Task<bool> Play(string file,double volume,double delayMs)
        {
            Wave wave;
            if (disposed || volume <= .001 || volume > 1 || !bank.TryGetValue(file, out wave))
                return Task.FromResult(false);
            var owner = new CancellationTokenSource();
            lock (voices) { voices.Add(owner); }
            return Task.Run(delegate {
                try {
                    return Output(wave, wave.Render(volume, delayMs), owner.Token);
                } finally {
                    lock (voices) { voices.Remove(owner); owner.Dispose(); }
                }
            });
        }
        private static bool Output(Wave wave,byte[] data,CancellationToken cancel)
        {
            if (cancel.IsCancellationRequested) return false;
            using (var ready=new AutoResetEvent(false))
            {
                IntPtr device;
                var fmt=wave.Format;
                if (waveOutOpen(out device,UInt32.MaxValue,ref fmt,ready.SafeWaitHandle.DangerousGetHandle(),IntPtr.Zero,0x50000)!=0) return false;
                var buffer=GCHandle.Alloc(data,GCHandleType.Pinned);
                int size=Marshal.SizeOf(typeof(Header));
                IntPtr header=Marshal.AllocHGlobal(size);
                bool prepared=false;
                try {
                    Marshal.StructureToPtr(new Header { Data=buffer.AddrOfPinnedObject(), Size=(uint)data.Length },header,false);
                    prepared=waveOutPrepareHeader(device,header,size)==0;
                    if (!prepared || cancel.IsCancellationRequested || waveOutWrite(device,header,size)!=0) return false;
                    var handles=new WaitHandle[]{ready,cancel.WaitHandle};
                    int timeout=(int)(data.Length*1000L/fmt.BytesPerSecond)+2000;
                    while ((((Header)Marshal.PtrToStructure(header,typeof(Header))).Flags&1)==0)
                        if (WaitHandle.WaitAny(handles,timeout)!=0) { waveOutReset(device); return false; }
                    return true;
                } finally {
                    if (prepared) waveOutUnprepareHeader(device,header,size);
                    waveOutClose(device); Marshal.FreeHGlobal(header); buffer.Free();
                }
            }
        }
        public void Stop()
        {
            lock (voices) { foreach (var voice in voices) voice.Cancel(); }
        }
        public void Dispose() { disposed=true; Stop(); }
    }
}

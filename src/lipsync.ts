import type { Orb, Viseme } from './orb';

// Drives the orb from an HTMLAudioElement.
//
// Two layers:
//   1) Always-on: Web Audio AnalyserNode → RMS amplitude → orb.setTalkEnergy(t).
//      Zero extra deps. Works for any sound source.
//   2) Optional: if `wawa-lipsync` is installed, dynamically imported and used
//      to drive orb.playViseme(name) per frame for actual viseme shapes.
//      Falls through silently if the package isn't installed.
//
// ponytail: amplitude is the laziest signal that already conveys "speaking
// intensity"; upgrade path to wawa is a single dynamic import.

type WawaModule = {
  Lipsync: new (opts?: Record<string, unknown>) => {
    connectAudio: (el: HTMLAudioElement) => void;
    processAudio: () => void;
    viseme?: string;
  };
};

const VISEME_MAP: Record<string, Viseme> = {
  // wawa names → our viseme set; map unknowns to 'rest'.
  AA: 'AA', A: 'AA', aa: 'AA',
  EE: 'EE', E: 'EE', ee: 'EE',
  OH: 'OH', O: 'OH', oh: 'OH',
  OO: 'OO', U: 'OO', oo: 'OO',
  MM: 'MM', M: 'MM', mm: 'MM',
  FV: 'FV', F: 'FV', V: 'FV', fv: 'FV',
  rest: 'rest', silence: 'rest', sil: 'rest',
};

export async function attachLipsync(orb: Orb, audio: HTMLAudioElement): Promise<() => void> {
  const AudioCtor: typeof AudioContext =
    window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtor) throw new Error('Web Audio not supported');
  const ctx = new AudioCtor();
  const source = ctx.createMediaElementSource(audio);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  analyser.smoothingTimeConstant = 0.6;
  source.connect(analyser);
  analyser.connect(ctx.destination);
  const buf = new Float32Array(analyser.fftSize);

  // Try to load wawa-lipsync; tolerate absence. Variable path so TS doesn't
  // try to resolve the module at typecheck.
  let wawa: InstanceType<WawaModule['Lipsync']> | null = null;
  try {
    const modPath = 'wawa-lipsync';
    const mod = (await import(/* @vite-ignore */ modPath)) as unknown as WawaModule;
    wawa = new mod.Lipsync({ history: 8 });
    wawa.connectAudio(audio);
  } catch {
    // not installed; amplitude path only.
  }

  let raf = 0;
  let lastViseme: Viseme = 'rest';

  const tick = () => {
    analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    const rms = Math.sqrt(sum / buf.length);
    // Compress RMS into a useful talk-energy range. -50 dBFS .. -10 dBFS.
    const db = 20 * Math.log10(rms + 1e-6);
    const energy = Math.max(0, Math.min(1, (db + 50) / 40));
    orb.setTalkEnergy(energy);

    if (wawa) {
      wawa.processAudio();
      const v = wawa.viseme;
      if (typeof v === 'string') {
        const mapped = VISEME_MAP[v] ?? 'rest';
        if (mapped !== lastViseme) {
          orb.playViseme(mapped, energy * 0.85);
          lastViseme = mapped;
        }
      }
    }
    raf = requestAnimationFrame(tick);
  };

  // Resume context on first user gesture (browser autoplay policy).
  const resume = () => { ctx.resume().catch(() => {}); window.removeEventListener('pointerdown', resume); };
  window.addEventListener('pointerdown', resume);

  raf = requestAnimationFrame(tick);
  return () => { cancelAnimationFrame(raf); ctx.close().catch(() => {}); };
}

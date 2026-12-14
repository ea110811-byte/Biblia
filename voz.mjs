// Voz natural (Piper) que funciona dentro del navegador, sin internet una vez descargada.
// Motor: ONNX Runtime Web (MIT) + piper-phonemize / espeak-ng (ver LICENSES-voz.txt).
// Voz: es_MX-claude-high del proyecto Piper (Apache 2.0).
const BASE = new URL('./', import.meta.url).href;
const HF = 'https://huggingface.co/rhasspy/piper-voices/resolve/main/es/es_MX/claude/high/';
const MODEL = 'es_MX-claude-high.onnx';
const CACHE = 'biblia-voz-1';
let ort = null, session = null, cfg = null, phWasm = null, phData = null;

async function cached(url) { const c = await caches.open(CACHE); const r = await c.match(url); return r || null; }

// ¿Ya está descargada la voz?
export async function isDownloaded() {
  try { return !!(await cached(HF + MODEL)) && !!(await cached(HF + MODEL + '.json')); } catch { return false; }
}

// Descarga la voz (una sola vez) con avance 0..1
export async function download(onProgress) {
  const c = await caches.open(CACHE);
  const js = await fetch(HF + MODEL + '.json'); if (!js.ok) throw new Error('No se pudo descargar la configuración de la voz');
  await c.put(HF + MODEL + '.json', js);
  const r = await fetch(HF + MODEL); if (!r.ok || !r.body) throw new Error('No se pudo descargar la voz');
  const total = +(r.headers.get('Content-Length') || 0) || 63e6, rd = r.body.getReader(), parts = []; let got = 0;
  for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); got += value.length; onProgress && onProgress(Math.min(1, got / total)); }
  await c.put(HF + MODEL, new Response(new Blob(parts), { headers: { 'Content-Type': 'application/octet-stream' } }));
  // también el motor, para que funcione sin internet
  await Promise.all(['piper_phonemize.wasm', 'piper_phonemize.data', 'ort-wasm-simd-threaded.wasm', 'ort-wasm-simd-threaded.mjs', 'ort.wasm.min.mjs', 'piper_phonemize.mjs'].map(f => fetch(BASE + f).catch(() => {})));
}

export async function remove() { session = null; cfg = null; await caches.delete(CACHE); }

// Prepara el motor (tarda unos segundos la primera vez)
export async function init() {
  if (session) return;
  const [cj, cm] = [await cached(HF + MODEL + '.json'), await cached(HF + MODEL)];
  if (!cj || !cm) throw new Error('La voz no está descargada');
  cfg = await cj.json();
  ort = ort || await import(BASE + 'ort.wasm.min.mjs');
  ort.env.wasm.wasmPaths = BASE; ort.env.wasm.numThreads = 1; ort.env.logLevel = 'error';
  session = await ort.InferenceSession.create(new Uint8Array(await cm.arrayBuffer()), { executionProviders: ['wasm'] });
  if (!phWasm) { phWasm = await WebAssembly.compile(await (await fetch(BASE + 'piper_phonemize.wasm')).arrayBuffer()); phData = await (await fetch(BASE + 'piper_phonemize.data')).arrayBuffer(); }
}

// Texto → números de fonemas (espeak-ng)
export async function phonemize(text, voice = 'es-419') {
  if (!phWasm) { phWasm = await WebAssembly.compile(await (await fetch(BASE + 'piper_phonemize.wasm')).arrayBuffer()); phData = await (await fetch(BASE + 'piper_phonemize.data')).arrayBuffer(); }
  const { createPiperPhonemize } = await import(BASE + 'piper_phonemize.mjs');
  const lines = [];
  const mod = await createPiperPhonemize({
    print: l => { try { lines.push(JSON.parse(l).phoneme_ids); } catch {} },
    printErr: () => {},
    noInitialRun: true,
    instantiateWasm: (imports, ok) => { WebAssembly.instantiate(phWasm, imports).then(inst => ok(inst)); return {}; },
    getPreloadedPackage: () => phData.slice(0),
    locateFile: f => BASE + f
  });
  mod.callMain(['-l', voice, '--input', JSON.stringify([{ text }]), '--espeak_data', '/espeak-ng-data']);
  return lines.flat();
}

// Texto → audio WAV (Blob)
export async function speak(text, rate = 1) { const r = await synth(text, rate); return wav(r.pcm, r.sr); }

// Texto → muestras de audio {pcm: Float32Array, sr}. rate > 1 = más rápido (con la propia voz)
export async function synth(text, rate = 1) {
  await init();
  const ids = await phonemize(text, (cfg.espeak && cfg.espeak.voice) || 'es-419');
  if (!ids.length) throw new Error('Sin fonemas');
  const inf = cfg.inference || {}, sr = (cfg.audio && cfg.audio.sample_rate) || 22050;
  const feeds = {
    input: new ort.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, ids.length]),
    input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
    scales: new ort.Tensor('float32', Float32Array.from([inf.noise_scale ?? 0.667, (inf.length_scale ?? 1) / (rate || 1), inf.noise_w ?? 0.8]), [3])
  };
  if (cfg.num_speakers > 1) feeds.sid = new ort.Tensor('int64', BigInt64Array.from([0n]), [1]);
  const out = await session.run(feeds);
  return { pcm: Float32Array.from(out.output.data), sr };
}

function wav(f32, sr) {
  const n = f32.length, b = new DataView(new ArrayBuffer(44 + n * 2)), w = (o, s) => [...s].forEach((ch, i) => b.setUint8(o + i, ch.charCodeAt(0)));
  w(0, 'RIFF'); b.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt '); b.setUint32(16, 16, true); b.setUint16(20, 1, true); b.setUint16(22, 1, true);
  b.setUint32(24, sr, true); b.setUint32(28, sr * 2, true); b.setUint16(32, 2, true); b.setUint16(34, 16, true); w(36, 'data'); b.setUint32(40, n * 2, true);
  for (let i = 0, o = 44; i < n; i++, o += 2) { const s = Math.max(-1, Math.min(1, f32[i])); b.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
  return new Blob([b.buffer], { type: 'audio/wav' });
}

// Video export: canvases in, one MP4 (H.264) out; WebM (VP9) where the browser cannot encode H.264.
import { Muxer as Mp4Muxer, ArrayBufferTarget as Mp4Target } from 'mp4-muxer';
import { Muxer as WebmMuxer, ArrayBufferTarget as WebmTarget } from 'webm-muxer';

export async function makeVideo(w, h, fps = 30) {
  if (typeof VideoEncoder === 'undefined') throw new Error('This browser cannot encode video. Use the desktop app or Chrome, or export PNG frames instead.');
  w -= w % 2; h -= h % 2;
  const bitrate = Math.round(w * h * fps * 0.12), tries = [['avc1.640033', 'mp4'], ['avc1.4d0033', 'mp4'], ['avc1.42e033', 'mp4'], ['vp09.00.40.08', 'webm'], ['vp8', 'webm']];
  let pick = null;
  for (const [codec, ext] of tries) { try { const s = await VideoEncoder.isConfigSupported({ codec, width: w, height: h, bitrate, framerate: fps }); if (s.supported) { pick = { codec, ext }; break; } } catch { /* next */ } }
  if (!pick) throw new Error('No video encoder is available here. Export PNG frames instead.');
  const mp4 = pick.ext === 'mp4', target = mp4 ? new Mp4Target() : new WebmTarget();
  const muxer = mp4 ? new Mp4Muxer({ target, video: { codec: 'avc', width: w, height: h }, fastStart: 'in-memory' }) : new WebmMuxer({ target, video: { codec: pick.codec === 'vp8' ? 'V_VP8' : 'V_VP9', width: w, height: h, frameRate: fps } });
  let err = null, n = 0;
  const enc = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: (e) => { err = e; } });
  enc.configure({ codec: pick.codec, width: w, height: h, bitrate, framerate: fps });
  const crop = document.createElement('canvas'); crop.width = w; crop.height = h; const cg = crop.getContext('2d');
  return {
    width: w, height: h, ext: pick.ext,
    async add(canvas, frames = 1) {                           // show this picture for `frames` video frames
      cg.drawImage(canvas, 0, 0, w, h);
      for (let k = 0; k < frames; k++) { if (err) throw err; const vf = new VideoFrame(crop, { timestamp: Math.round(n * 1e6 / fps), duration: Math.round(1e6 / fps) }); enc.encode(vf, { keyFrame: n % (fps * 2) === 0 }); vf.close(); n++; if (enc.encodeQueueSize > 20) await new Promise(r => setTimeout(r, 10)); }
    },
    async finish() { await enc.flush(); if (err) throw err; muxer.finalize(); enc.close(); return new Blob([target.buffer], { type: mp4 ? 'video/mp4' : 'video/webm' }); },
  };
}

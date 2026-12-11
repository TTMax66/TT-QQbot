/**
 * 音频转码 —— 把各路 TTS 服务吐出来的东西变成 QQ 能发的 SILK。
 *
 * QQ 语音条只吃 SILK（文件头 `#!SILK_V3`），而 TTS 服务一般给 mp3/wav，
 * 所以这里分三段：
 *
 *   1. 认格式（wav / silk / mp3 / ogg / 裸 PCM）；
 *   2. wav 走纯 JS：解 PCM → 重采样到 16k 单声道 → 交给 silk-wasm 编码。
 *      这条路径**不需要 ffmpeg**，是默认推荐的服务端输出格式；
 *   3. mp3/ogg 走 ffmpeg（本机没装就让用户改 wav，或把 ffmpeg 放进
 *      程序目录的 `tools/`、`bin/`）。
 *
 * 采样率固定 16k：QQ 的语音条按 16k 播，服务端给 24k/44.1k 直接编进 SILK
 * 会被当 16k 播出来 —— 听起来又尖又快，这是最容易被误判成"TTS 坏了"的坑。
 */
import { spawn } from 'node:child_process';
import { isSilk, isWav, getDuration, encode as silkEncode, decode as silkDecode } from '../vendor/silk-wasm/index.mjs';

/** QQ 语音条用的采样率 */
export const SAMPLE_RATE = 16000;

/** 认格式：返回 'wav' | 'silk' | 'mp3' | 'ogg' | 'm4a' | 'pcm16' | '' */
export function sniffAudio(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? []);
  if (b.length < 4) return '';
  if (isSilk(b) || b.subarray(0, 10).toString('latin1').includes('#!SILK')) return 'silk';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WAVE') return 'wav';
  if (b.subarray(0, 4).toString('latin1') === 'OggS') return 'ogg';
  if (b.subarray(4, 8).toString('latin1') === 'ftyp') return 'm4a';
  if (b.subarray(0, 3).toString('latin1') === 'ID3') return 'mp3';
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return 'mp3';
  return '';
}

/**
 * 解析 WAV 成 float32 单声道。
 *
 * 支持 PCM 8/16/24/32 位与 32/64 位浮点，以及 WAVE_FORMAT_EXTENSIBLE
 * （`0xFFFE`，很多服务端返回的 wav 就是这种，只看前两个字节会误判成未知格式）。
 */
export function decodeWav(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.subarray(0, 4).toString('latin1') !== 'RIFF') throw new Error('不是 WAV（缺 RIFF 头）');
  let off = 12;
  let fmt = null;
  let data = null;
  while (off + 8 <= b.length) {
    const id = b.subarray(off, off + 4).toString('latin1');
    const size = b.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      fmt = {
        format: b.readUInt16LE(body),
        channels: b.readUInt16LE(body + 2),
        sampleRate: b.readUInt32LE(body + 4),
        bits: b.readUInt16LE(body + 14),
      };
      // 扩展格式：子格式真正的编码在前 2 字节
      if (fmt.format === 0xfffe && size >= 40) fmt.format = b.readUInt16LE(body + 24);
    } else if (id === 'data') {
      data = b.subarray(body, Math.min(b.length, body + size));
    }
    off = body + size + (size & 1); // 块按 2 字节对齐
  }
  if (!fmt) throw new Error('WAV 里没有 fmt 块');
  if (!data) throw new Error('WAV 里没有 data 块');
  const { format, channels, bits } = fmt;
  if (!channels || channels < 1) throw new Error('WAV 声道数为 0');
  const bytesPer = bits >> 3;
  if (!bytesPer) throw new Error(`WAV 位深不认识：${bits}`);
  const frames = Math.floor(data.length / (bytesPer * channels));
  const out = new Float32Array(frames);

  for (let i = 0; i < frames; i++) {
    let mix = 0;
    const base = i * bytesPer * channels;
    for (let ch = 0; ch < channels; ch++) {
      const p = base + ch * bytesPer;
      let v = 0;
      if (format === 3) {
        v = bits === 64 ? data.readDoubleLE(p) : data.readFloatLE(p);
      } else if (bits === 8) {
        v = (data[p] - 128) / 128;
      } else if (bits === 16) {
        v = data.readInt16LE(p) / 32768;
      } else if (bits === 24) {
        const raw = data[p] | (data[p + 1] << 8) | (data[p + 2] << 16);
        v = (raw & 0x800000 ? raw - 0x1000000 : raw) / 8388608;
      } else if (bits === 32) {
        v = data.readInt32LE(p) / 2147483648;
      } else {
        throw new Error(`WAV 位深不认识：${bits}`);
      }
      mix += v;
    }
    out[i] = mix / channels;
  }
  return { samples: out, sampleRate: fmt.sampleRate || SAMPLE_RATE };
}

/**
 * 线性插值重采样。
 *
 * 只做语音够用的质量，不追 HIFI —— 最终还要进 SILK 的有损编码，
 * 在这里上高阶滤波除了变慢没有收益。
 */
export function resample(samples, from, to = SAMPLE_RATE) {
  if (!from || from === to || !samples.length) return samples;
  const ratio = from / to;
  const n = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const src = i * ratio;
    const a = Math.floor(src);
    const t = src - a;
    const s0 = samples[a] ?? 0;
    const s1 = samples[a + 1] ?? s0;
    out[i] = s0 + (s1 - s0) * t;
  }
  return out;
}

/** 裸 PCM（s16le 单声道）包成 WAV */
export function pcmToWav(buf, sampleRate = SAMPLE_RATE) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0, 'latin1');
  hdr.writeUInt32LE(36 + b.length, 4);
  hdr.write('WAVE', 8, 'latin1');
  hdr.write('fmt ', 12, 'latin1');
  hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(1, 20);
  hdr.writeUInt16LE(1, 22);
  hdr.writeUInt32LE(sampleRate, 24);
  hdr.writeUInt32LE(sampleRate * 2, 28);
  hdr.writeUInt16LE(2, 32);
  hdr.writeUInt16LE(16, 34);
  hdr.write('data', 36, 'latin1');
  hdr.writeUInt32LE(b.length, 40);
  return Buffer.concat([hdr, b]);
}

/** float32 → 16k 单声道 s16le 的 WAV（silk-wasm 吃的输入） */
export function encodeWav16(samples, sampleRate = SAMPLE_RATE) {
  const n = samples.length;
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, samples[i] ?? 0));
    data.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0, 'latin1');
  hdr.writeUInt32LE(36 + data.length, 4);
  hdr.write('WAVE', 8, 'latin1');
  hdr.write('fmt ', 12, 'latin1');
  hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(1, 20); // PCM
  hdr.writeUInt16LE(1, 22); // mono
  hdr.writeUInt32LE(sampleRate, 24);
  hdr.writeUInt32LE(sampleRate * 2, 28);
  hdr.writeUInt16LE(2, 32);
  hdr.writeUInt16LE(16, 34);
  hdr.write('data', 36, 'latin1');
  hdr.writeUInt32LE(data.length, 40);
  return Buffer.concat([hdr, data]);
}

/**
 * 用 ffmpeg 把任意音频转成 16k 单声道 wav。
 *
 * 从 stdin 喂、stdout 收，不落临时文件 —— 落盘就要处理"并发写同一个临时名"
 * 和"进程被强杀留下垃圾"两件事，能省则省。
 */
export function ffmpegToWav(buf, ffmpegPath) {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) {
      reject(new Error('没找到 ffmpeg：这台机器的 TTS 输出是 mp3/ogg，需要转成 wav 或 silk 才能发。装个 ffmpeg（放进程序目录 tools/ 或 PATH），或把服务端的输出格式改成 wav。'));
      return;
    }
    const args = ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'wav', 'pipe:1'];
    const child = spawn(ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const errs = [];
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      reject(new Error('ffmpeg 转码超时（60 秒）'));
    }, 60_000);
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => errs.push(c));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`ffmpeg 起不来：${err?.message ?? err}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`ffmpeg 转码失败（退出码 ${code}）：${Buffer.concat(errs).toString('utf8').slice(0, 300)}`));
        return;
      }
      resolve(Buffer.concat(out));
    });
    child.stdin.on('error', () => {
      /* 子进程提前退出会 EPIPE，close 事件里已经有真原因 */
    });
    child.stdin.end(buf);
  });
}

/**
 * 任意音频 → SILK。返回 `{ silk, durationMs, source }`。
 *
 * `source` 只用于报错和日志（"这次走的是 wav 纯 JS 还是 ffmpeg"）。
 */
export async function toSilk(buf, opts = {}) {
  const kind = sniffAudio(buf);
  if (kind === 'silk') {
    const duration = getDuration(buf, 20) || 0;
    return { silk: Buffer.from(buf), durationMs: duration, source: 'silk（本来就是）' };
  }
  let wav = null;
  if (kind === 'wav') {
    wav = Buffer.from(buf);
  } else if (!kind) {
    /**
     * 认不出格式 = 多半是裸 PCM（OpenAI 系服务 `response_format:'pcm'` 返回的
     * 就是不带头的 s16le）。按 16 位单声道、配置里的采样率当输入；猜错了
     * 顶多音调不对，会在试听里立刻暴露出来。
     */
    const rate = Number(opts.sampleRate) || SAMPLE_RATE;
    wav = pcmToWav(buf, rate);
  } else {
    wav = await ffmpegToWav(buf, opts.ffmpegPath);
  }
  const info = decodeWav(wav);
  const mono = resample(info.samples, info.sampleRate, SAMPLE_RATE);
  const pcmWav = encodeWav16(mono, SAMPLE_RATE);
  const { data, duration } = await silkEncode(new Uint8Array(pcmWav), 0);
  const durationMs = duration || Math.round((mono.length / SAMPLE_RATE) * 1000);
  // 过短（<0.3 秒）的语音条客户端会当成"空消息"，提前拦一下
  if (durationMs < 300) throw new Error(`合成结果只有 ${durationMs}ms，太短了（客户端会当成空消息），检查 TTS 服务是不是出错了`);
  return {
    silk: Buffer.from(data),
    durationMs,
    source: kind === 'wav' ? 'wav（纯 JS）' : kind === '' ? '裸 PCM' : `${kind}→ffmpeg`,
  };
}

/**
 * SILK → 16k WAV（后台试听用）。
 *
 * 走的是"解码回 PCM 再包 WAV"，所以试听到的就是**真正发出去的那份声音**，
 * 而不是合成服务的原始输出 —— 采样率、截断、音量这些转换问题能当场听出来。
 */
export async function silkToWav(silk) {
  // 解码器是异步的（wasm 首次调用要等模块加载），这里必须 await
  const { data } = await silkDecode(new Uint8Array(silk), SAMPLE_RATE);
  return pcmToWav(Buffer.from(data), SAMPLE_RATE);
}

/** SILK 时长（毫秒）；模型/日志里给个"3.2 秒"用 */
export function silkDurationMs(silk) {
  try {
    return getDuration(silk, 20) || 0;
  } catch {
    return 0;
  }
}

export { isWav };

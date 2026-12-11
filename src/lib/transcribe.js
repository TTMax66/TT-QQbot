/**
 * 语音转写：让模型「听」得见语音，听不见就如实说听不了。
 *
 * 来源优先级：
 *   1. **平台自带 ASR**（`asr_refer_text`）——QQ 官方对语音几乎都会给，最省事也最准；
 *   2. **宿主 `speechToText` 服务**——平台没给时才试；宿主的 Remote 层只校验
 *      16kHz 单声道 PCM16 WAV，其它格式（QQ 常见 SILK/AMR）大概率解不了；
 *   3. 都拿不到 → 返回一句「听不了（原因），别猜内容」，**绝不猜**。
 *
 * 为什么单独一个模块：这段逻辑要能单测（假 speech 服务、假文件），
 * 放在 index.js 的闭包里就没法测。
 */

import fs from 'node:fs';

/** 是不是 WAV（RIFF....WAVE）。 */
export function isWav(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  );
}

/**
 * 从文件头猜音频扩展名（只用于**把失败原因说清楚**，不做转码）。
 * 猜不到返回空串。
 */
export function sniffAudioExt(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return '';
  if (isWav(buf)) return '.wav';
  if (buf.subarray(0, 3).toString('ascii') === 'ID3') return '.mp3';
  if (buf.subarray(0, 6).toString('ascii') === '#!AMR\n') return '.amr';
  if (buf.subarray(0, 9).toString('ascii') === '#!SILK_V3') return '.silk';
  // SILK 的另一种常见头（部分平台去掉 '#'）
  if (buf.subarray(0, 8).toString('ascii') === 'SILK_V3') return '.silk';
  return '';
}

/**
 * 试宿主的语音转写服务。
 *
 * @param {object|null} speech  宿主 `speechToText` 服务（`resolve` + `transcribe`）
 * @param {string} filePath     本地音频文件
 * @param {{language?:string, signal?:AbortSignal}} [opts]
 * @returns {Promise<{ok:true,text:string,via:string} | {ok:false,note:string,ext:string}>}
 */
export async function transcribeWithHost(speech, filePath, { language = 'zh', signal } = {}) {
  if (!speech || typeof speech.resolve !== 'function' || typeof speech.transcribe !== 'function') {
    return { ok: false, note: '宿主没有 speechToText 服务', ext: '' };
  }
  if (!filePath) return { ok: false, note: '语音没有落到本地', ext: '' };

  let buf;
  try {
    buf = fs.readFileSync(filePath);
  } catch (err) {
    return { ok: false, note: `读不到语音：${err?.message ?? err}`, ext: '' };
  }
  if (!buf.length) return { ok: false, note: '语音文件是空的', ext: '' };
  const ext = sniffAudioExt(buf);

  try {
    const spec = speech.resolve({ audio: buf, ...(language ? { language } : {}) });
    const out = await speech.transcribe(spec, signal ?? new AbortController().signal);
    const text = typeof out === 'string' ? out : out?.text;
    if (text && String(text).trim()) return { ok: true, text: String(text).trim(), via: 'host', ext };
    return { ok: false, note: '宿主转写返回空文本', ext };
  } catch (err) {
    return { ok: false, note: `宿主转写失败：${err?.message ?? err}`, ext };
  }
}

/** 失败原因 → 给模型看的一句话（明确「别猜内容」）。 */
export function asrFailureNote(note) {
  const n = String(note ?? '').trim();
  return n ? `听不了（${n}），别猜内容` : '听不了，别猜内容';
}

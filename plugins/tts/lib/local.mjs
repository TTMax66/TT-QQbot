/**
 * 本机自带语音（不需要任何在线服务、不需要 Docker）。
 *
 * 三个平台各用系统自带的合成器，输出统一是 **16 位 PCM 的 WAV**，
 * 交给 `lib/audio.mjs` 直接转 SILK：
 *
 *   · Windows —— .NET `System.Speech`（SAPI，Win10/11 自带，中文需装中文语音包：
 *     「设置 → 时间和语言 → 语音 → 添加语音」）；
 *   · macOS   —— `say`（系统自带，中文声音如 "Tingting"）；
 *   · Linux   —— `espeak-ng` / `espeak`（多数发行版 `apt install espeak-ng`）。
 *
 * 为什么不用临时文件直接走 argv 传文本：中文、引号、换行、`$`、反引号在
 * PowerShell / shell 里各有各的转义规矩，错一个就是合成失败或念出奇怪的东西。
 * 这里一律**把正文写成 UTF-8 临时文件**，命令里只出现路径和音色名，
 * 路径用单引号包住（Windows 下再把 `'` 双写），彻底绕开转义问题。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const PLATFORM = process.platform;

/** 把速度倍率（0.5~2）换成 SAPI / say 的语速参数 */
function rateFor(speed, scale) {
  const s = Number(speed) > 0 ? Number(speed) : 1;
  const v = Math.round((s - 1) * scale);
  return Math.max(-scale, Math.min(scale, v));
}

/** 跑一个命令，收集 stderr；超时就杀掉 */
function run(cmd, args, { timeoutMs = 60_000, stdin } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(new Error(`启动 ${cmd} 失败：${err?.message ?? err}`));
      return;
    }
    let errText = '';
    child.stderr?.on('data', (b) => {
      if (errText.length < 2000) errText += String(b);
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      reject(new Error(`本机语音合成超时（${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);
    timer.unref?.();
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`找不到 ${cmd}：${err?.message ?? err}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(errText.trim() || `${cmd} 退出码 ${code}`));
    });
    if (stdin) child.stdin?.end(stdin);
  });
}

/** PowerShell 单引号字符串：内部的 ' 双写 */
function psq(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

/** 临时目录：优先 TEMP，拿不到就用系统 tmp；用完删掉 */
function tempPath(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-local-'));
  return { dir, file: path.join(dir, name) };
}

/**
 * 列出本机可用的音色（Windows SAPI / macOS say / espeak）。
 * 探测用；拿不到就返回空数组，不抛错。
 */
export async function systemVoices() {
  try {
    if (PLATFORM === 'win32') {
      const script =
        'Add-Type -AssemblyName System.Speech;' +
        '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;' +
        '$s.GetInstalledVoices() | ForEach-Object { $_.VoiceInfo.Name };' +
        '$s.Dispose()';
      const out = await capture('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
      return out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
    if (PLATFORM === 'darwin') {
      const out = await capture('say', ['-v', '?']);
      return out
        .split(/\r?\n/)
        .map((l) => l.replace(/\s+\S.*$/, '').trim())
        .filter(Boolean);
    }
    const out = await capture('espeak-ng', ['--voices']);
    return out
      .split(/\r?\n/)
      .slice(1)
      .map((l) => l.trim().split(/\s+/)[1])
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** 跑命令并收集 stdout（给 systemVoices 用） */
function capture(cmd, args) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }
    let out = '';
    let err = '';
    child.stdout.on('data', (b) => {
      out += String(b);
    });
    child.stderr.on('data', (b) => {
      err += String(b);
    });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err || `退出码 ${code}`))));
  });
}

/**
 * 用系统自带的合成器念一段话。
 *
 * @param {object} o
 * @param {string} o.text
 * @param {string} [o.voice] 音色名（留空用系统默认）
 * @param {number} [o.speed] 语速倍率 0.5~2
 * @param {number} [o.timeoutMs]
 * @returns {Promise<{audio: Buffer, contentType: string}>} WAV
 */
export async function systemSynth({ text, voice, speed = 1, timeoutMs = 60_000 }) {
  const body = String(text ?? '').trim();
  if (!body) throw new Error('要合成的文字是空的');
  const t = tempPath('tts.txt');
  const wav = path.join(t.dir, 'out.wav');
  try {
    fs.writeFileSync(t.file, body, 'utf8');
    if (PLATFORM === 'win32') {
      const rate = rateFor(speed, 10);
      const script = [
        'Add-Type -AssemblyName System.Speech',
        '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
        `$t = [IO.File]::ReadAllText(${psq(t.file)}, [Text.Encoding]::UTF8)`,
        voice ? `try { $s.SelectVoice(${psq(voice)}) } catch { Write-Error ('找不到音色 ' + ${psq(voice)}); exit 2 }` : '',
        `$s.Rate = ${rate}`,
        `$s.SetOutputToWaveFile(${psq(wav)})`,
        '$s.Speak($t)',
        '$s.Dispose()',
      ]
        .filter(Boolean)
        .join('; ');
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs });
    } else if (PLATFORM === 'darwin') {
      const wpm = Math.max(80, Math.min(400, Math.round(180 * (Number(speed) > 0 ? Number(speed) : 1))));
      const args = ['-r', String(wpm), '-o', wav, '--data-format=LEI16@22050', '-f', t.file];
      if (voice) args.unshift('-v', voice);
      await run('say', args, { timeoutMs });
    } else {
      const wpm = Math.max(80, Math.min(450, Math.round(175 * (Number(speed) > 0 ? Number(speed) : 1))));
      const base = ['-s', String(wpm), '-w', wav, '-f', t.file];
      const voiceArgs = voice ? ['-v', voice] : [];
      try {
        await run('espeak-ng', [...voiceArgs, ...base], { timeoutMs });
      } catch (err) {
        if (!/找不到 espeak-ng/.test(String(err?.message))) throw err;
        await run('espeak', [...voiceArgs, ...base], { timeoutMs });
      }
    }

    let wavBuf;
    try {
      wavBuf = fs.readFileSync(wav);
    } catch {
      throw new Error('系统语音合成没产出音频文件（音色名可能不对，或系统没有这个合成器）');
    }
    if (wavBuf.length < 1000) throw new Error('系统语音合成产出的是空文件');
    return { audio: wavBuf, contentType: 'audio/wav' };
  } finally {
    try {
      fs.rmSync(t.dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/** 当前平台用哪个合成器（后台/日志显示用） */
export function systemLabel() {
  if (PLATFORM === 'win32') return 'Windows 系统语音（SAPI）';
  if (PLATFORM === 'darwin') return 'macOS say';
  return 'Linux espeak';
}

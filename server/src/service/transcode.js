'use strict';
/**
 * VVC → H.264 离线转码。
 *
 * 背景：部分剧集上游只提供 ByteVC2（H.266/VVC）片源，浏览器与 Android
 * WebView 都没有 VVC 解码能力，直接播放只会黑屏。本模块调用外部 ffmpeg
 * （需含 vvc 软解，ffmpeg 7.0+）把这类片源转成 H.264 缓存，命中缓存后
 * 与普通集别无二致。
 *
 * ffmpeg 的查找顺序（找到即止，探测失败逐级回退）：
 *   1. 环境变量 HONGGUO_FFMPEG（Android 端由 MainActivity 注入
 *      nativeLibraryDir 下 libffmpeg_bin.so 的绝对路径；桌面端也可手工指定）；
 *   2. Config 'runtime.ffmpeg_path'；
 *   3. PATH 上的 'ffmpeg'。
 *
 * 转码总开关 runtime.transcode / HONGGUO_TRANSCODE（默认 auto）：
 *   - auto  找得到 ffmpeg 就开，找不到就关（历史行为）；
 *   - on    强制开启：找不到 ffmpeg 时每次转码都明确报错，而不是静默退回提示层；
 *   - off   强制关闭：即使环境里有 ffmpeg 也不转码，BVC2 集一律走「下载后本地播放」。
 * 非法取值回落到 auto。
 *
 * 编码器自动选择（首次调用时探测并缓存）：
 *   - libx264（桌面 GPL 构建）→ CRF 24 质量模式，画质最稳；
 *   - h264_mediacodec / h264_v4l2m2m（Android 硬件编码）→ 码率模式，
 *     码率按源文件大小 ÷ 时长 95% 折算（硬编没有 CRF，只能按码率走）；
 *   - 都没有 → available() = false，转码静默关闭，行为退回到
 *     「BVC2 不支持提示」，不影响其它任何功能。
 */

const { spawn, spawnSync } = require('child_process');
const Config = require('../util/config');
const Log = require('../util/log');
const { errMsg } = require('../util/common');

/** 探测结果缓存：undefined=未探测，null=不可用，string=可执行文件路径。 */
let cachedBin = undefined;
/** 编码器探测缓存：undefined=未探测，null=没有可用的 H.264 编码器。 */
let cachedEncoder = undefined;
/** 开关解析缓存：undefined=未读，'auto'|'on'|'off'。 */
let cachedMode = undefined;

/**
 * 读转码总开关：auto（默认）/ on / off。
 * 环境变量 HONGGUO_TRANSCODE 优先于配置文件 runtime.transcode，非法值回落 auto。
 * @returns {'auto'|'on'|'off'}
 */
function mode() {
  if (cachedMode !== undefined) return cachedMode;
  const raw = Config.str('runtime.transcode', 'auto');
  const t = String(raw).trim().toLowerCase();
  cachedMode = (t === 'on' || t === 'off') ? t : 'auto';
  return cachedMode;
}

function probe(binPath) {
  try {
    const r = spawnSync(binPath, ['-hide_banner', '-version'], {
      timeout: 15000,
      encoding: 'utf8',
    });
    if (r.status !== 0) return false;
    return /^ffmpeg version/i.test(String(r.stdout || ''));
  } catch (e) {
    return false;
  }
}

/** 按查找顺序解析 ffmpeg 可执行文件，失败返回 null。 */
function resolveBin() {
  const candidates = [];
  const env = Log.env('HONGGUO_FFMPEG', null);
  if (env !== null && env !== '') candidates.push(env);
  const cfg = Config.get('runtime.ffmpeg_path');
  const cfgStr = (cfg === null || cfg === undefined) ? '' : String(cfg).trim();
  if (cfgStr !== '') candidates.push(cfgStr);
  candidates.push('ffmpeg');
  for (const c of candidates) {
    if (probe(c)) return c;
  }
  return null;
}

/**
 * 转码是否启用（首次调用时探测并缓存）。
 * 开关为 off 时恒为 false 且不探测 ffmpeg；为 on 时探测不到会明确告警。
 */
function available() {
  if (mode() === 'off') return false;
  if (cachedBin === undefined) {
    cachedBin = resolveBin();
    if (cachedBin === null) {
      if (mode() === 'on') {
        Log.warn('runtime.transcode=on 但找不到 ffmpeg：VVC 转码不可用'
          + '（可设 HONGGUO_FFMPEG 或 runtime.ffmpeg_path）');
      } else {
        Log.info('ffmpeg 未找到：VVC 自动转码关闭（可设 HONGGUO_FFMPEG 或 runtime.ffmpeg_path）');
      }
    } else {
      Log.info('ffmpeg 可用：' + cachedBin);
    }
  }
  return cachedBin !== null;
}

/** 返回探测到的 ffmpeg 路径（未探测时先探测）；不可用或开关关闭时返回 null。 */
function bin() {
  available();
  return cachedBin === undefined ? null : cachedBin;
}

/**
 * 探测可用的 H.264 编码器，按优先级返回：
 * 'libx264' | 'h264_mediacodec' | 'h264_v4l2m2m' | null。
 */
function encoder() {
  if (cachedEncoder !== undefined) return cachedEncoder;
  cachedEncoder = null;
  if (!available()) return null;
  try {
    const r = spawnSync(bin(), ['-hide_banner', '-encoders'], {
      timeout: 15000,
      encoding: 'utf8',
    });
    const out = String(r.stdout || '');
    if (/ libx264 /.test(out)) cachedEncoder = 'libx264';
    else if (/ h264_mediacodec /.test(out)) cachedEncoder = 'h264_mediacodec';
    else if (/ h264_v4l2m2m /.test(out)) cachedEncoder = 'h264_v4l2m2m';
  } catch (e) {
    cachedEncoder = null;
  }
  Log.info('H.264 编码器：' + (cachedEncoder === null ? '无（转码关闭）' : cachedEncoder));
  return cachedEncoder;
}

/**
 * 用 ffmpeg 自身读一遍输入容器拿到时长（秒）；拿不到返回 0。
 * 只起一个「只有 -i」的进程：它会因没给输出而立刻退出，stderr 里的
 * Duration 行就是我们要的。硬编码器需要按时长折算码率，就靠这一步。
 */
function probeDuration(src) {
  try {
    const r = spawnSync(bin(), ['-hide_banner', '-i', src], {
      timeout: 20000,
      encoding: 'utf8',
    });
    const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(r.stderr || ''));
    if (m === null) return 0;
    return (Number(m[1]) * 3600) + (Number(m[2]) * 60) + Number(m[3]);
  } catch (e) {
    return 0;
  }
}

/**
 * 把 VVC 片源转码成 H.264 mp4。
 *
 * 音频（AAC）直接复制不重编；faststart 把 moov 挪到文件头，
 * 保证 <video> 边下边播。
 *
 * @param {string} src 输入（减壳后的 VVC mp4）
 * @param {string} dst 输出 mp4 路径（不可与 src 相同）
 * @param {number} [srcSize] 源文件字节数（硬编码器折算码率用）
 * @returns {Promise<void>} 成功 resolve；失败 reject（含 ffmpeg 错误摘要）
 */
function transcodeToAvc(src, dst, srcSize) {
  const enc = encoder();
  if (enc === null) {
    return Promise.reject(new Error('没有可用的 H.264 编码器（libx264 / mediacodec / v4l2m2m 均不存在）'));
  }
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', src];
  if (enc === 'libx264') {
    // 质量模式：画质对齐源码率，速度优先（单集 2~3 分钟内完成）。
    args.push('-c:v', 'libx264', '-preset', 'fast', '-crf', '24');
  } else {
    // 硬编没有 CRF，按源文件码率 95% 走（留点余量给容器/音频）。
    const dur = probeDuration(src);
    let kbps = 2500;
    if (dur > 0 && srcSize > 0) {
      kbps = Math.round((srcSize * 8) / dur / 1000 * 0.95);
    }
    if (!(kbps >= 300)) kbps = 300;
    if (kbps > 8000) kbps = 8000;
    args.push('-c:v', enc, '-b:v', kbps + 'k');
    Log.info('转码 ' + enc + '：源 ' + (srcSize / 1048576).toFixed(1) + 'MB / '
      + dur.toFixed(0) + 's → ' + kbps + 'kbps');
  }
  args.push('-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart', dst);
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin(), args, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) {
      reject(new Error('ffmpeg 启动失败：' + errMsg(e)));
      return;
    }
    let errTail = '';
    child.stderr.on('data', (d) => {
      errTail += String(d);
      if (errTail.length > 4000) errTail = errTail.slice(-4000);
    });
    child.on('error', (e) => reject(new Error('ffmpeg 启动失败：' + errMsg(e))));
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const last = errTail.trim().split('\n').pop() || '';
      reject(new Error('ffmpeg 退出码 ' + code + '：' + last));
    });
  });
}

module.exports = {
  mode,
  available,
  bin,
  encoder,
  probeDuration,
  transcodeToAvc,
};

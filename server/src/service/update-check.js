'use strict';
/**
 * 启动时的版本检查：向 GitHub Releases 查一次最新版本，与本地版本比较。
 *
 * 设计要点：
 *  - 只在启动时查一次，不轮询、不定时。
 *  - 永不抛异常、永不阻塞启动：网络不通、被墙、限流、返回格式变了，
 *    都只当作「没查到」，服务照常运行。更新提示是锦上添花，不是依赖。
 *  - 比较只在两边都是合法语义化版本（x.y.z，可带 v 前缀）时进行；
 *    任一边解析不出来就不比较，避免误报「有更新」。
 *  - 不自动下载、不自动安装：只在控制台打印一行提示，由用户决定。
 *
 * 发布页：https://github.com/sunnysky123/hongguo-web/releases
 * 接口：GET https://api.github.com/repos/sunnysky123/hongguo-web/releases/latest
 *       返回 { tag_name: "v1.5.0", html_url: "...", ... }
 */
const Http = require('../util/http');
const Json = require('../util/json');
const Log = require('../util/log');

/** 发布仓库（写死：本项目不发到别处，没必要做成配置）。 */
const REPO = 'sunnysky123/hongguo-web';

/** 最新版本接口。latest 只返回非 prerelease、非 draft 的最新一版。 */
const API_URL = 'https://api.github.com/repos/' + REPO + '/releases/latest';

/** 发布页地址（提示里给用户点）。 */
const RELEASES_URL = 'https://github.com/' + REPO + '/releases';

/** 请求超时（毫秒）。启动期检查，超时要短，不能让用户等。 */
const TIMEOUT_MS = 8000;

/**
 * 解析语义化版本号为 [major, minor, patch]。
 *
 * 接受 "1.5.0"、"v1.5.0"、" 1.5.0 "；也容忍 "1.5"（patch 补 0）。
 * 带预发布/构建后缀（如 "1.5.0-beta"、"1.5.0+build"）的版本视为不合法：
 * 本项目从未发过预发布版，遇到就当无法比较，而不是猜它的先后。
 *
 * @param {string} v 版本字符串
 * @returns {number[]|null} 三段数字；解析失败返回 null
 */
function parseVersion(v) {
  if (v === null || v === undefined) return null;
  let s = String(v).trim().toLowerCase();
  if (s === '') return null;
  if (s.startsWith('v')) s = s.slice(1);
  if (!/^\d+(\.\d+){1,2}$/.test(s)) return null;
  const parts = s.split('.').map((x) => parseInt(x, 10));
  while (parts.length < 3) parts.push(0);
  return parts;
}

/**
 * 比较两个版本：a > b 返回 1，a < b 返回 -1，相等返回 0。
 * 任一边解析失败返回 null（表示「无法比较」）。
 *
 * @param {string} a
 * @param {string} b
 * @returns {number|null}
 */
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (pa === null || pb === null) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

/**
 * 把响应体解析成对象；非 JSON（如被网关替换成的 HTML 错误页）返回 null。
 * 这里必须兜住：GitHub 不可达时中间设备常返回 HTML，不能让它变成异常。
 */
function parseBody(body) {
  try {
    const j = Json.parseObject(body);
    return (j && typeof j === 'object') ? j : null;
  } catch (e) {
    return null;
  }
}

/**
 * 从 GitHub releases/latest 的 JSON 响应里取出最新版本号。
 *
 * 优先取 tag_name（形如 v1.5.0，与 release.yml 的 tag 规则一致）；
 * 没有时退而取 name（形如「红果web 1.5.0」），从里面抠出第一段版本号。
 * 两处都取不到返回 null。
 *
 * @param {string} body 响应正文
 * @returns {string|null}
 */
function extractLatestVersion(body) {
  const j = parseBody(body);
  if (j === null) return null;
  const tag = Json.optStr(j.tag_name, '').trim();
  if (parseVersion(tag) !== null) return tag;
  const name = Json.optStr(j.name, '').trim();
  const m = name.match(/v?\d+(\.\d+){1,2}/);
  return m === null ? null : m[0];
}

/**
 * 执行一次版本检查并打印结果。
 *
 * 返回值供自检与测试用：正常启动路径不关心它，调用方也不必 await。
 *
 * @param {object} [opts]
 * @param {string} [opts.current]  本地版本，默认取 Config.version()
 * @param {string} [opts.url]      接口地址，默认 GitHub latest
 * @param {function} [opts.log]    日志函数，默认 Log.info（测试时可替换）
 * @param {function} [opts.fetch]  取数函数 (url) => Promise<string|null>，测试时可替换
 * @returns {Promise<object>} { state: 'update'|'latest'|'skipped'|'error', latest, url, message }
 */
async function check(opts = {}) {
  const o = opts || {};
  const log = typeof o.log === 'function' ? o.log : Log.info;
  const current = o.current !== undefined ? o.current : require('../util/config').version();
  const url = o.url !== undefined ? o.url : API_URL;

  // 本地版本号读不到（package.json 缺失或损坏）时不查：
  // 没有比较基准，查了也没法判断，白打一次网络请求。
  if (parseVersion(current) === null) {
    return { state: 'skipped', latest: null, url: RELEASES_URL, message: '本地版本号无效' };
  }

  let body;
  try {
    body = o.fetch !== undefined
      ? await o.fetch(url)
      : await fetchLatest(url);
  } catch (e) {
    // 网络/限流/解析失败都属于「没查到」，不是错误：记一行，不打扰用户
    log('版本检查未完成（' + (e && e.message ? e.message : e) + '），可手动查看 ' + RELEASES_URL);
    return { state: 'error', latest: null, url: RELEASES_URL, message: e && e.message ? e.message : String(e) };
  }
  if (body === null || body === undefined) {
    log('版本检查未完成（接口无内容），可手动查看 ' + RELEASES_URL);
    return { state: 'error', latest: null, url: RELEASES_URL, message: '接口无内容' };
  }

  let latest;
  let releaseUrl;
  try {
    latest = extractLatestVersion(body);
    releaseUrl = extractReleaseUrl(body);
  } catch (e) {
    // 解析层的任何意外都归为「没查到」
    log('版本检查未完成（响应解析失败），可手动查看 ' + RELEASES_URL);
    return { state: 'error', latest: null, url: RELEASES_URL, message: '响应解析失败' };
  }
  const cmp = latest === null ? null : compareVersions(latest, current);
  if (cmp === null) {
    // 远端版本号认不出来：不猜、不误报
    log('版本检查未完成（远端版本号无法识别），可手动查看 ' + RELEASES_URL);
    return { state: 'error', latest, url: RELEASES_URL, message: '远端版本号无法识别' };
  }

  if (cmp > 0) {
    log('发现新版本 ' + normalizeV(latest) + '（当前 ' + normalizeV(current) + '），请前往 '
      + (releaseUrl || RELEASES_URL) + ' 下载更新');
    return { state: 'update', latest, url: releaseUrl || RELEASES_URL, message: '' };
  }

  // 已是最新或本地更新（开发中的版本号可能高于已发布版本）都不提示：
  // 用户不需要在每次启动时被告知「你已是最新」，那是噪声。
  return { state: 'latest', latest, url: RELEASES_URL, message: '' };
}

/** 请求 GitHub latest 接口，返回响应正文；非 2xx 或空体返回 null。 */
async function fetchLatest(url) {
  const r = await Http.send({
    url,
    method: 'GET',
    timeoutMs: TIMEOUT_MS,
    headers: {
      // GitHub API 要求带 User-Agent，否则 403
      'User-Agent': 'hongguo-web-update-check',
      'Accept': 'application/vnd.github+json',
    },
  });
  if (!r.ok()) return null;
  const text = r.text();
  return text.trim() === '' ? null : text;
}

/** 从响应里取 html_url（该版本的发布页），取不到返回 null。 */
function extractReleaseUrl(body) {
  const j = parseBody(body);
  if (j === null) return null;
  const u = Json.optStr(j.html_url, '').trim();
  return /^https?:\/\//i.test(u) ? u : null;
}

/** 版本号统一补 v 前缀显示，与发布页 tag 一致。 */
function normalizeV(v) {
  const s = String(v).trim();
  return s.startsWith('v') || s.startsWith('V') ? s : 'v' + s;
}

module.exports = {
  REPO, API_URL, RELEASES_URL, TIMEOUT_MS,
  parseVersion, compareVersions, extractLatestVersion, check,
};

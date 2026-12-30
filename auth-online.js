/*!
 * 自动连播助手 (Auto Video Player) · 在线授权模块
 * -----------------------------------------------------------------------------
 * 著作权所有 (c) 2026 胡昱晨 (hu_yu_chen)。保留所有权利。
 *
 * 本文件为「自动连播助手」项目的组成部分，受《中华人民共和国著作权法》及
 * 国际著作权条约保护，作品自创作完成之日起自动享有著作权。
 *
 * 开源授权：本项目以 MIT 许可证开源，完整条款见 LICENSE 文件。
 *           依据 MIT 条款，任何副本或实质性部分均须保留本版权声明。
 *
 * 署名保护：不得删除、篡改、隐匿或伪造本版权头及作者署名；
 *           未经权利人书面许可，任何人不得宣称自己为本作品的原始作者，
 *           亦不得以作者名义进行宣传、推广或背书。
 *
 * 修改标注：修改本文件并再行分发时，须显著标注「已修改」及修改日期。
 *
 * 免责声明：本作品按「现状」（AS IS）提供，不提供任何明示或默示担保。
 *
 * Copyright (c) 2026 胡昱晨 (hu_yu_chen). All rights reserved.
 * Licensed under the MIT License - see the LICENSE file for full terms.
 * This copyright notice must be retained in all copies or substantial portions.
 * -----------------------------------------------------------------------------
 *
 * 【V2 授权系统 · 浏览器扩展接入层】
 *
 * 服务端：https://auth.dixunblog.cn/api/v2/{init,activate,heartbeat,refresh,trial}.php
 *          （2026-11-13 授权站启用 SSL，http 已由服务器 301 跳转到 https）
 * 协议要点（依据官方开发文档）：
 *   1. init.php  POST {app_key}                → RSA 公钥 / server_time / heartbeat_interval
 *   2. activate  POST {app_key, data}          → data 为内层 JSON 经 RSA-2048 PKCS#1 v1.5
 *                                               分块加密后 Base64；内层含 timestamp/nonce/
 *                                               sign/auth_code/fingerprint/device_info
 *   3. heartbeat POST {timestamp,nonce,sign,token} 固定 5 秒，15 秒无心跳判离线
 *   4. refresh   POST {timestamp,nonce,sign,token,refresh_token,fingerprint}
 *   5. 错误码：401 令牌无效 / 403 强制下线 / 410 已过期 / 423 待审核 / 429 过频
 *
 * 【v2.2.3 授权有效性原则】心跳只用于同步服务端状态，不决定授权是否可用。
 * 用户不可能 7×24 在线：断网几小时/几天/几周，只要本地凭证仍在授权期限内、
 * 且服务端没有明确 403/410 撤销，就一直放行；恢复联网后自动回到 online，
 * 无需重新输入卡密。JWT 与刷新令牌都过期时，用本地保存的卡密静默重新激活。
 *
 * 【v2.2.6 服务器时间校准】所有请求的 timestamp 与本地状态时间基准统一用
 * serverNow()（本机时间 + init.php / heartbeat.php 的 server_time 算出的偏移），
 * 客户机系统时钟偏差不再导致「请求已过期（时间差异常）」；遇该类错误会强制重新
 * init 同步并自动重试一次。偏移持久化在 state.serverTimeOffset，SW 重启后自动恢复。
 *
 * 【v2.2.5 到期自动禁用】上面的原则不等于「到期可以无限续命」：无论心跳是否新鲜，
 * 每次状态判定都先过 localLicenseValidity()；本地期限超期 1 天仍未联网核验就停手，
 * 不再把到期禁用完全押在服务端 410 上。心跳 200 也不再无条件清除 revoked ——
 * 后台停用（403）解封后可自动恢复，到期（410）则必须服务端明确续期或重新激活。
 *
 * 浏览器侧三个特殊处理（桌面 SDK 不需要考虑）：
 *   - WebCrypto 不支持 RSAES-PKCS1-v1_5「加密」（只支持 OAEP），这里用 BigInt 手写；
 *   - 浏览器拿不到 CPU/硬盘/MAC/主板序列号，用扩展安装 ID + 运行环境信息构造
 *     符合文档格式（≥3 个 64 位十六进制 SHA-256 组件）的设备指纹；
 *   - MV3 Service Worker 会被回收，5 秒心跳由 offscreen 文档里的 Worker 驱动。
 *
 * 本模块是纯算法 + 状态机，不直接依赖 chrome.*：运行环境通过 configure() 注入，
 * 因此可以在 Service Worker、popup、Node（自检/签发工具）三处复用同一份实现。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.APOnline = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  // 【公开发布版】作者密钥以密文常量保存，运行时还原（与作者原版行为完全一致）。
  // 这是可逆的密封/混淆，用于避免明文密钥被直接扫描，并非密码学加密。
  function apUnsealOnline(h) {
    var k = 'AVP-Public-Sealed-2026', o = '';
    for (var i = 0; i < h.length; i += 2) {
      o += String.fromCharCode(parseInt(h.substr(i, 2), 16) ^ k.charCodeAt((i / 2) % k.length));
    }
    return o;
  }

  // ============================== 作者配置区 ==============================
  // APP_KEY 由作者用 `node tools/set-appkey.js --app-key <后台AppKey>` 写入。
  // 在填入前本模块不会向服务器发起任何请求（isAppKeyConfigured() === false）。
  const CONFIG = {
    API_BASE: 'https://auth.dixunblog.cn/api/v2/',
    APP_KEY: apUnsealOnline('121d0f153417505d5a01183550005a50534f00510003716e344e3243540a59074b6054'),
    // 开发文档「配置」表公开的客户端密钥（服务端同值），参与 SHA-256 签名
    CLIENT_SECRET: apUnsealOnline('123e2569312d0b0d5b531f6536040f17015979554b17017574080e'),
    HEARTBEAT_MS: 5000,                 // 服务端固定 5 秒
    ONLINE_FRESH_MS: 17000,             // 17 秒内有过成功心跳 → 显示「在线」
    // v2.2.3：GRACE_MS 只用于区分「短暂抖动」和「长期离线」的提示文案，
    // 不再是可用性闸门。断网时长不决定授权是否有效。
    GRACE_MS: 5 * 60 * 1000,
    // 授权是否可用只看两件事：本地凭证是否仍在授权期限内、服务端是否明确撤销。
    // v2.2.5：到期后的联网核验窗口由 7 天收紧到 1 天（容忍客户端时钟偏差 /
    // 服务端时区差异 / 刚好在到期日前后断网），超期即停手，心跳再新鲜也不放行。
    EXPIRE_VERIFY_GRACE_MS: 1 * 24 * 3600 * 1000,
    // 服务端没返回到期时间时，从最后一次成功校验起算的兜底期限（够长，
    // 避免"未知期限"被误判成过期；联网后仍以服务端状态为准）。
    UNKNOWN_EXPIRE_MS: 90 * 24 * 3600 * 1000,
    // 长期断网后 JWT / refresh_token 双双过期时的静默重激活最小间隔
    REVERIFY_MIN_MS: 5 * 60 * 1000,
    PUBLIC_KEY_TTL_MS: 12 * 3600 * 1000,
    REQUEST_TIMEOUT_MS: 12000,
    STATE_KEY: 'apOnlineState',
    SIGN_MODE: 'values'                 // 'values'=文档安全章节/C#/Java；'kv'=Python 示例写法
  };
  // =========================================================================

  // ---------- 运行环境（可注入，便于 Node 测试） ----------
  let injected = null;
  const memStore = {};

  function chromeStorage() {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return null;
    return {
      get: (key) => new Promise((resolve) => {
        try {
          chrome.storage.local.get(key, (r) => resolve((r && r[key]) || null));
        } catch (e) { resolve(null); }
      }),
      set: (key, val) => new Promise((resolve) => {
        try { chrome.storage.local.set({ [key]: val }, () => resolve()); }
        catch (e) { resolve(); }
      })
    };
  }

  async function defaultOfflineKey() {
    // 优先读本地 state：activate 刚写入即可见，避免 storage.sync 异步写回的竞态
    try {
      const s = await env().storage.get(CONFIG.STATE_KEY);
      if (s && s.offlineKey) return s.offlineKey;
    } catch (e) {}
    return new Promise((resolve) => {
      try {
        if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.sync) { resolve(''); return; }
        // 兼容 v2.1.x 老用户：离线码原先只存在 sync.licenseKey
        chrome.storage.sync.get({ licenseKey: '' }, (r) => resolve((r && r.licenseKey) || ''));
      } catch (e) { resolve(''); }
    });
  }

  function env() {
    if (injected) return injected;
    const store = chromeStorage() || {
      get: async (k) => (k in memStore ? memStore[k] : null),
      set: async (k, v) => { memStore[k] = v; }
    };
    injected = {
      storage: store,
      fetchFn: (url, opts) => fetch(url, opts),
      now: () => Date.now(),
      random: (len) => {
        const b = new Uint8Array(len);
        (globalThis.crypto || {}).getRandomValues(b);
        return b;
      },
      offlineKey: defaultOfflineKey,
      license: getLicenseApi()
    };
    return injected;
  }

  /** 注入测试替身；传 null 可恢复默认环境 */
  function configure(overrides) {
    serverClockOffset = 0;   // 换环境（测试 / SW 重载）不继承上一次的时钟偏移
    serverClockAt = 0;
    injected = overrides ? Object.assign({
      storage: { get: async () => null, set: async () => {} },
      fetchFn: async () => ({ text: async () => '{}' }),
      now: () => Date.now(),
      random: (len) => {
        const b = new Uint8Array(len);
        (globalThis.crypto || {}).getRandomValues(b);
        return b;
      },
      offlineKey: async () => '',
      license: getLicenseApi()
    }, overrides) : null;
    return injected;
  }

  function getLicenseApi() {
    if (typeof APLicense !== 'undefined' && APLicense) return APLicense;
    if (globalThis.APLicense) return globalThis.APLicense;
    if (typeof require === 'function') {
      try { return require('./license.js'); } catch (e) {}
    }
    return null;
  }

  function isAppKeyConfigured() {
    return !!(CONFIG.APP_KEY && CONFIG.APP_KEY.indexOf('__') !== 0);
  }

  // ---------- 基础工具 ----------
  const enc = (s) => new TextEncoder().encode(String(s));
  const hexOf = (bytes) => Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');

  function sha256Hex(str) {
    const L = env().license || getLicenseApi();
    if (!L || typeof L.sha256 !== 'function') throw new Error('SHA-256 实现不可用（license.js 未加载）');
    return hexOf(L.sha256(enc(str)));
  }

  function base64FromBytes(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }

  function bytesFromBase64(b64) {
    const s = atob(String(b64).replace(/\s/g, ''));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  function concatBytes(arrs) {
    const total = arrs.reduce((n, a) => n + a.length, 0);
    const out = new Uint8Array(total);
    let p = 0;
    arrs.forEach(a => { out.set(a, p); p += a.length; });
    return out;
  }

  function randomHex(bytesLen) {
    return hexOf(env().random(bytesLen));
  }

  // ---------- 签名 ----------
  /**
   * 文档「安全机制」：SHA256(timestamp + nonce + 按参数名排序后的**值**拼接 + client_secret)
   * 文档 Python 示例却是 `k=v&...&timestamp=...&nonce=...&client_secret=...`，
   * 两者矛盾。默认按前者（C#/Java/易语言 SDK 一致）；activate 失败时会自动用
   * 后者重试一次并记住可用模式，避免不同服务端版本导致签不进去。
   */
  function calcSign(bizParams, timestamp, nonce, mode) {
    const keys = Object.keys(bizParams || {}).sort();
    let s;
    if (mode === 'kv') {
      const paramStr = keys.map(k => k + '=' + String(bizParams[k])).join('&');
      s = paramStr + '&timestamp=' + timestamp + '&nonce=' + nonce + '&client_secret=' + CONFIG.CLIENT_SECRET;
    } else {
      s = String(timestamp) + String(nonce) +
        keys.map(k => String(bizParams[k])).join('') + CONFIG.CLIENT_SECRET;
    }
    return sha256Hex(s);
  }

  function stamp(signMode) {
    // v2.2.6：时间戳必须用服务端校准时间，本机系统时钟偏差会被服务端判「请求已过期」
    const timestamp = String(Math.floor(serverNow() / 1000));
    const nonce = randomHex(8);
    return { timestamp, nonce };
  }

  function signedBody(bizParams, extra, signMode) {
    const { timestamp, nonce } = stamp();
    const body = {
      timestamp: timestamp,
      nonce: nonce,
      sign: calcSign(bizParams, timestamp, nonce, signMode)
    };
    return Object.assign(body, extra || {});
  }

  // ---------- RSA-2048 PKCS#1 v1.5 加密（WebCrypto 不提供） ----------
  function readTLV(buf, pos) {
    const tag = buf[pos++];
    let len = buf[pos++];
    if (len & 0x80) {
      const n = len & 0x7f;
      len = 0;
      for (let i = 0; i < n; i++) len = (len << 8) | buf[pos++];
    }
    return { tag, start: pos, end: pos + len, value: buf.subarray(pos, pos + len) };
  }

  function parsePublicKey(pem) {
    const b64 = String(pem || '')
      .replace(/-----[^-]+-----/g, '')
      .replace(/\s/g, '');
    const der = bytesFromBase64(b64);
    const spki = readTLV(der, 0);
    const alg = readTLV(der, spki.start);
    const bit = readTLV(der, alg.end);           // BIT STRING
    const inner = bit.value.subarray(1);         // 首字节 = unused bits
    const rs = readTLV(inner, 0);                // RSAPublicKey ::= SEQUENCE { n, e }
    const nTlv = readTLV(inner, rs.start);
    const eTlv = readTLV(inner, nTlv.end);
    let nb = nTlv.value;
    if (nb[0] === 0) nb = nb.subarray(1);        // INTEGER 前导 0
    let eb = eTlv.value;
    if (eb[0] === 0) eb = eb.subarray(1);
    return {
      n: bytesToBigInt(nb),
      e: bytesToBigInt(eb),
      k: nb.length
    };
  }

  function bytesToBigInt(b) {
    let x = 0n;
    for (let i = 0; i < b.length; i++) x = (x << 8n) | BigInt(b[i]);
    return x;
  }

  function bigIntToBytes(x, len) {
    const out = new Uint8Array(len);
    for (let i = len - 1; i >= 0; i--) { out[i] = Number(x & 0xffn); x >>= 8n; }
    return out;
  }

  function modPow(base, exp, mod) {
    let r = 1n, x = base % mod;
    let e = exp;
    while (e > 0n) {
      if (e & 1n) r = (r * x) % mod;
      x = (x * x) % mod;
      e >>= 1n;
    }
    return r;
  }

  function randomNonZero(len) {
    const out = new Uint8Array(len);
    let i = 0;
    let guard = 0;
    while (i < len && guard++ < 32) {
      const chunk = env().random(len - i);
      for (let j = 0; j < chunk.length && i < len; j++) {
        if (chunk[j] !== 0) out[i++] = chunk[j];
      }
    }
    // 随机数源异常（全 0）时退化填充，保证 PKCS#1 的 PS 段绝不含 0x00
    while (i < len) out[i++] = 1;
    return out;
  }

  /** 返回 Base64（多块密文顺序拼接），与桌面 SDK 的 RsaEncrypt 完全一致 */
  function rsaEncryptPkcs1(publicKeyPem, plaintext) {
    const { n, e, k } = parsePublicKey(publicKeyPem);
    const msg = enc(plaintext);
    const blockSize = k - 11;                    // PKCS#1 v1.5 至少 11 字节开销
    const blocks = [];
    const count = Math.max(1, Math.ceil(msg.length / blockSize));
    for (let i = 0; i < count; i++) {
      const m = msg.subarray(i * blockSize, (i + 1) * blockSize);
      const ps = randomNonZero(k - 3 - m.length);
      // EM = 0x00 || 0x02 || PS(非零) || 0x00 || M
      const em = concatBytes([new Uint8Array([0, 2]), ps, new Uint8Array([0]), m]);
      const c = modPow(bytesToBigInt(em), e, n);
      blocks.push(bigIntToBytes(c, k));
    }
    return base64FromBytes(concatBytes(blocks));
  }

  // ---------- 服务器时间校准（v2.2.6） ----------
  // init.php / heartbeat.php 返回的 server_time 是服务端权威时间（unix 秒）。
  // activate / heartbeat / refresh / trial 的请求都要带 timestamp，服务端会校验
  // 「请求时间 vs 服务器时间」的差值；客户机 NTP 未同步 / 手动改过系统时间时，
  // 差个十几分钟就会直接回「请求已过期（时间差异常：NNNN秒）」，激活彻底失败。
  // 这里把「服务端时间 - 本机时间」的偏移持久化，所有签名时间戳与本地状态时间
  // 基准统一用 serverNow()，本机时钟偏差不再影响授权。
  let serverClockOffset = 0;   // 毫秒：server_now = 本机 now + offset
  let serverClockAt = 0;       // 上次同步时的本机时刻

  function serverNow() {
    return env().now() + serverClockOffset;
  }

  /** 用服务端返回的 server_time 校准；兼容秒 / 毫秒，异常值一律忽略 */
  function syncServerTime(value, now) {
    const n = Number(value);
    if (!isFinite(n) || n <= 0) return 0;
    const serverMs = n > 1e12 ? n : n * 1000;
    const localMs = now == null ? env().now() : now;
    const off = Math.round(serverMs - localMs);
    if (Math.abs(off) > 10 * 365 * 24 * 3600 * 1000) return 0;
    serverClockOffset = off;
    serverClockAt = localMs;
    return off;
  }

  /** 服务端「时间差异常」类错误（用于自动重新同步后重试） */
  function isClockSkewResponse(r) {
    if (!r) return false;
    const t = String(r.message || r.msg || '');
    return /时间差|请求已过期|时间戳|timestamp|时钟|系统时间/i.test(t);
  }

  // ---------- 设备指纹 ----------
  async function loadState() {
    const s = await env().storage.get(CONFIG.STATE_KEY);
    const st = (s && typeof s === 'object') ? s : {};
    // Service Worker 被回收 / 模块重载后内存归零，从持久化状态恢复偏移
    if (typeof st.serverTimeOffset === 'number' && isFinite(st.serverTimeOffset)) {
      serverClockOffset = st.serverTimeOffset;
      serverClockAt = Number(st.serverTimeAt) || 0;
    } else {
      serverClockOffset = 0;
      serverClockAt = 0;
    }
    return st;
  }

  async function saveState(patch) {
    const s = Object.assign({}, await loadState(), patch);
    // loadState() 会用旧 state 覆盖内存 offset，这里再按本次 patch 校正一次
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'serverTimeOffset')) {
      serverClockOffset = Number(patch.serverTimeOffset) || 0;
      serverClockAt = Number(patch.serverTimeAt) || env().now();
    }
    await env().storage.set(CONFIG.STATE_KEY, s);
    return s;
  }

  function navInfo() {
    const n = (typeof navigator !== 'undefined' && navigator) ? navigator : {};
    let tz = '';
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
    return {
      ua: n.userAgent || '',
      lang: n.language || '',
      platform: n.platform || '',
      cores: n.hardwareConcurrency || 0,
      tz: tz,
      extId: (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) || 'node'
    };
  }

  /** 文档要求：final + components（≥3 个组件，每个 64 位十六进制 SHA-256） */
  async function buildFingerprint() {
    const state = await loadState();
    let deviceId = state.deviceId;
    if (!deviceId) {
      deviceId = randomHex(16);
      await saveState({ deviceId });
    }
    const n = navInfo();
    const components = {
      // 主组件：扩展本地持久 ID（重装/换浏览器会变，服务端据此绑定设备）
      device: sha256Hex('AVP-DEVICE|' + deviceId),
      // 运行环境
      runtime: sha256Hex('AVP-RUNTIME|' + n.extId + '|' + n.ua + '|' + n.cores),
      // 区域/语言
      locale: sha256Hex('AVP-LOCALE|' + n.lang + '|' + n.tz + '|' + n.platform),
      // 系统信息
      system: sha256Hex('AVP-SYSTEM|' + n.platform + '|' + n.ua.length + '|' + n.cores)
    };
    const keys = Object.keys(components).sort();
    const final = sha256Hex(keys.map(k => components[k]).join(''));
    return { final, components, deviceId };
  }

  function deviceInfo() {
    const n = navInfo();
    return {
      // 服务端只定义了 windows / android 两种；浏览器扩展运行在桌面端，统一按 windows 上报
      platform: 'windows',
      os_version: n.platform || n.ua || 'Windows',
      is_virtual: false,
      virtual_type: ''
    };
  }

  // ---------- HTTP ----------
  async function post(api, body) {
    const E = env();
    let res;
    try {
      res = await E.fetchFn(CONFIG.API_BASE + api, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout)
          ? AbortSignal.timeout(CONFIG.REQUEST_TIMEOUT_MS) : undefined
      });
      const text = await res.text();
      try { return JSON.parse(text); }
      catch (e) { return { code: -1, message: '服务器返回内容不是 JSON', raw: String(text).slice(0, 120) }; }
    } catch (e) {
      return { code: -1, message: '无法连接授权服务器：' + ((e && e.message) || e) };
    }
  }

  function errMsg(r, fallback) {
    if (!r) return fallback;
    return r.message || r.msg || fallback;
  }

  // ---------- 状态判定（纯函数，便于测试） ----------
  /**
   * v2.2.3：本地凭证是否仍处于授权期限内。
   *
   * 判定**不看距上次心跳多久**。用户不可能 7×24 在线：断网几小时、几天甚至几周，
   * 只要服务端没有明确撤销、且本地记录的授权期限未过，授权就一直有效；
   * 恢复联网后由心跳把服务端的停用 / 续费 / 到期状态同步回来即可。
   */
  function localLicenseValidity(s, now) {
    if (!s || !s.token) return { ok: false, reason: 'notoken' };
    if (s.revoked) return { ok: false, reason: 'revoked' };
    if (s.expireAt > 0) {
      if (now <= s.expireAt + CONFIG.EXPIRE_VERIFY_GRACE_MS) {
        return { ok: true, reason: 'ok', expireAt: s.expireAt, pastExpire: now > s.expireAt };
      }
      return { ok: false, reason: 'expired-unverified', expireAt: s.expireAt };
    }
    const base = s.lastOkAt || s.activatedAt || 0;
    // 从未记录过时间（极老的 state / 手工导入）：没有期限信息就不该误杀
    if (!base || (now - base) <= CONFIG.UNKNOWN_EXPIRE_MS) {
      return { ok: true, reason: 'ok', expireAt: 0, pastExpire: false };
    }
    return { ok: false, reason: 'unknown-expire-unverified', expireAt: 0 };
  }

  function computeStatus(s, offlineResult, now) {
    s = s || {};
    const out = {
      ok: false,
      mode: 'none',
      source: 'none',
      reason: 'missing',
      msg: '未授权：请输入授权码',
      appKeyConfigured: isAppKeyConfigured(),
      expireAt: s.expireAt || 0,
      remainDays: s.remainDays || 0,
      lastOkAt: s.lastOkAt || 0,
      deviceId: s.deviceId || '',
      cloud: s.cloud || null,
      isTrial: !!s.isTrial,
      offlineAvailable: !!(offlineResult && offlineResult.ok)
    };
    const hasOffline = !!(offlineResult && offlineResult.ok);

    // v2.2.5 ①：本地期限判定是所有在线分支的前置条件，不再只在「心跳不新鲜」时才做。
    // 过去心跳 17 秒内新鲜就直接 ok=true，完全不看 expireAt；只要 heartbeat.php 一直
    // 返回 200，到期再久也照放。现在无论在线 / 断网都先过同一套期限规则。
    const local = s.token ? localLicenseValidity(s, now) : { ok: false, reason: 'notoken' };

    // 1) 心跳新鲜 + 本地凭证仍在授权期限（含 1 天核验窗口）→ 在线
    if (!s.revoked && s.token && s.lastOkAt &&
        (now - s.lastOkAt) <= CONFIG.ONLINE_FRESH_MS && local.ok) {
      Object.assign(out, {
        ok: true, mode: 'online', source: 'online', reason: 'ok',
        msg: '在线授权有效' + (s.expireAt ? ' · 到期 ' + fmtDateMs(s.expireAt) : '')
      });
      return out;
    }

    // 2) 断网 / 服务器不可达：只要本地凭证还在授权期限内就继续放行。
    //    source 必须保持 'online' —— 后台据此维持 5 秒心跳通道，重连后自动恢复，
    //    否则一旦停掉心跳就再也不会有人把服务端状态同步回来。
    if (local.ok) {
      const age = now - (s.lastOkAt || 0);
      const shortBreak = age <= CONFIG.GRACE_MS;
      Object.assign(out, {
        ok: true,
        mode: shortBreak ? 'grace' : 'disconnected',
        source: 'online',
        reason: 'ok',
        msg: shortBreak
          ? '授权有效 · 网络短暂中断（联网后自动恢复，无需重新激活）'
          : '授权有效 · 当前离线，联网后自动恢复，无需重新激活' +
            (s.expireAt ? '（到期 ' + fmtDateMs(s.expireAt) + '）' : ''),
        awaitingReconnect: true
      });
      return out;
    }

    // 本地期限已过（或长期未核验）且一直没能拿到服务端有效状态：需要用户介入。
    // source 仍标 online，后台据此继续保留心跳通道，联网后由服务端给出权威结论。
    if (s.token && !s.revoked) {
      out.source = 'online';
      out.reason = local.reason;
      out.msg = '授权期限已过，请联网核验或联系作者续费';
    }

    // 3) v2.2.1 兼容策略：作者签发的 AVP1 离线码是**独立凭证**。
    //    v2.1.x 老用户升级后不需要联网、不需要重新激活，也不受在线会话过期、
    //    后台 403/410 停用或到期的影响 —— "旧授权不受新机制影响"的核心保证。
    if (hasOffline) {
      Object.assign(out, {
        ok: true, mode: 'offline', source: 'offline', reason: 'ok',
        msg: '离线授权有效' + (offlineResult.msg ? ' · ' + offlineResult.msg : '')
      });
      return out;
    }

    // 4) 后台明确禁用 / 到期：仅在没有任何有效离线码时停手
    if (s.revoked) {
      out.reason = s.revokedReason || 'revoked';
      out.msg = s.revokedMsg || '授权已被后台停用或已到期，请联系作者';
    }
    return out;
  }

  function fmtDateMs(ms) {
    if (!ms) return '永久';
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  async function getStatus() {
    const E = env();
    const s = await loadState();          // 同时恢复服务器时间偏移
    const now = serverNow();
    let offline = null;
    try {
      const raw = await E.offlineKey();
      const L = E.license || getLicenseApi();
      if (raw && L && typeof L.verifyLicense === 'function') {
        offline = L.verifyLicense(raw, '', now);
      }
    } catch (e) {}
    return computeStatus(s, offline, now);
  }

  // ---------- 接口封装 ----------
  async function getPublicKey(force) {
    const s = await loadState();
    if (!force && s.publicKey && s.publicKeyAt && (env().now() - s.publicKeyAt < CONFIG.PUBLIC_KEY_TTL_MS)) {
      return s.publicKey;
    }
    const r = await post('init.php', { app_key: CONFIG.APP_KEY });
    if (r.code !== 200 || !r.data || !r.data.public_key) {
      throw new Error(errMsg(r, '获取服务器公钥失败'));
    }
    // v2.2.6：init.php 的 server_time 是最可靠的校准源，激活请求发出前就一定拿到
    const patch = { publicKey: r.data.public_key, publicKeyAt: env().now() };
    if (r.data.server_time != null) {
      const off = syncServerTime(r.data.server_time, env().now());
      patch.serverTimeOffset = off;
      patch.serverTimeAt = env().now();
    }
    await saveState(patch);
    return r.data.public_key;
  }

  function parseExpire(data) {
    if (!data) return 0;
    if (data.remain_seconds) return serverNow() + Number(data.remain_seconds) * 1000;
    if (data.expire_time) {
      const ms = Date.parse(String(data.expire_time).replace(' ', 'T'));
      if (!isNaN(ms)) return ms;
    }
    return 0;
  }

  async function saveOfflineKey(raw) {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.sync) return false;
      await new Promise((resolve) => {
        chrome.storage.sync.set({ licenseKey: raw }, () => resolve());
      });
      return true;
    } catch (e) { return false; }
  }

  /**
   * 激活。在线卡密走 activate.php；以 AVP1 开头的是作者签发的应急离线码，
   * 直接本地校验后写入 storage.sync（与 v2.1.x 兼容）。
   */
  async function activate(rawCode) {
    const E = env();
    const code = String(rawCode || '').trim();
    if (!code) return { ok: false, msg: '请输入授权码' };
    const L = E.license || getLicenseApi();

    // 应急离线码：不联网，本地验签
    if (code.toUpperCase().indexOf('AVP1') === 0) {
      const st = (L && L.verifyLicense) ? L.verifyLicense(code, '', serverNow())
        : { ok: false, msg: '离线授权模块未加载' };
      if (!st.ok) return { ok: false, msg: st.msg, reason: st.reason };
      await saveOfflineKey(code);
      await saveState({ offlineKey: code });
      return {
        ok: true, msg: '应急离线授权已生效', mode: 'offline',
        state: computeStatus(await loadState(), st, serverNow())
      };
    }

    if (!isAppKeyConfigured()) {
      return { ok: false, msg: '插件尚未配置 AppKey，请联系作者获取可激活版本', reason: 'appkey' };
    }

    let publicKey;
    try { publicKey = await getPublicKey(); }
    catch (e) { return { ok: false, msg: e.message, reason: 'network' }; }

    const fp = await buildFingerprint();
    const s0 = await loadState();
    const signMode = s0.signMode || CONFIG.SIGN_MODE;

    const doActivate = async (mode) => {
      const inner = signedBody(
        { app_key: CONFIG.APP_KEY, auth_code: code },
        {
          auth_code: code,
          fingerprint: { final: fp.final, components: fp.components },
          device_info: deviceInfo()
        },
        mode
      );
      let data;
      try { data = rsaEncryptPkcs1(publicKey, JSON.stringify(inner)); }
      catch (e) { return { code: -1, message: 'RSA 加密失败：' + e.message }; }
      return post('activate.php', { app_key: CONFIG.APP_KEY, data: data });
    };

    let r = await doActivate(signMode);
    // v2.2.6：服务端判「请求已过期 / 时间差异常」时，强制重新 init.php 同步服务器
    // 时间，然后用校准后的 timestamp 自动重试一次（用户只需点一次激活）。
    // 常见诱因：本机时钟比服务器快/慢十几分钟且未开自动同步。
    if (isClockSkewResponse(r)) {
      try { publicKey = await getPublicKey(true); } catch (e) { /* 原公钥仍可用 */ }
      r = await doActivate(signMode);
    }
    // 文档两种签名写法矛盾：首次失败且疑似验签问题时，自动换另一种再试一次
    if (r.code !== 200 && (r.code === 400 || r.code === 401 || /签名|sign/i.test(errMsg(r, '')))) {
      const alt = signMode === 'values' ? 'kv' : 'values';
      const r2 = await doActivate(alt);
      if (r2.code === 200) { r = r2; await saveState({ signMode: alt }); }
    }

    if (r.code !== 200 || !r.data || !r.data.token) {
      const msg = errMsg(r, '激活失败');
      if (isClockSkewResponse(r)) {
        return { ok: false, reason: 'clock-skew',
          msg: '本机时间与授权服务器不一致（已自动校准重试仍未通过）：' + msg +
            '。请在系统设置里开启「自动设置时间」后重试' };
      }
      if (r.code === 423) return { ok: false, msg: '设备变更待审核：' + msg + '，请联系作者', reason: 'review' };
      if (r.code === 404) return { ok: false, msg: '授权码不存在或不属于本软件：' + msg, reason: 'notfound' };
      if (r.code === 410) return { ok: false, msg: '授权码已过期：' + msg, reason: 'expired' };
      if (r.code === 429) return { ok: false, msg: '操作过于频繁，请稍后再试', reason: 'ratelimit' };
      return { ok: false, msg: msg, reason: r.code < 0 ? 'network' : 'server' };
    }

    const d = r.data;
    await saveState({
      token: d.token,
      refreshToken: d.refresh_token || '',
      machineCode: fp.final,
      deviceId: fp.deviceId,
      expireAt: parseExpire(d),
      remainDays: Number(d.remain_days) || 0,
      lastOkAt: serverNow(),
      revoked: false,
      revokedReason: '',
      revokedMsg: '',
      activatedAt: serverNow(),
      authCode: code
    });
    return { ok: true, msg: '激活成功' + (d.remain_days ? ' · 剩余 ' + d.remain_days + ' 天' : ''), state: await getStatus() };
  }

  /** 刷新 JWT（服务端：24 小时有效，过期后 1 小时内可刷新） */
  async function refresh() {
    const s = await loadState();
    if (!s.token || !s.refreshToken) return { ok: false, msg: '没有可刷新的令牌', reason: 'notoken' };
    const mode = s.signMode || CONFIG.SIGN_MODE;
    const body = signedBody(
      { fingerprint: s.machineCode, refresh_token: s.refreshToken, token: s.token },
      {
        token: s.token,
        refresh_token: s.refreshToken,
        fingerprint: s.machineCode
      },
      mode
    );
    const r = await post('refresh.php', body);
    if (r.code !== 200 || !r.data || !r.data.token) {
      return { ok: false, msg: errMsg(r, '刷新令牌失败'), code: r.code, reason: r.code === 401 ? 'refresh-expired' : 'network' };
    }
    await saveState({
      token: r.data.token,
      refreshToken: r.data.refresh_token || s.refreshToken,
      lastOkAt: serverNow()
    });
    return { ok: true, msg: '令牌已刷新' };
  }

  /**
   * v2.2.3：长期断网后 JWT（服务端 24h）与 refresh_token 可能双双过期。
   * 旧逻辑里心跳会一直 401 → lastOkAt 永不更新 → 用户被迫重新输入卡密，
   * 即使卡密本身还在有效期内。这里用激活时保存在本地的卡密静默重新激活一次：
   * 服务端认可就换发新令牌，用户全程无感；失败则保持离线可用、下次再试，
   * 只有服务端明确判「已到期 410」才撤销（停用/到期由心跳 403/410 权威同步）。
   */
  async function reverify() {
    const E = env();
    const s = await loadState();
    const code = s.authCode;
    if (!code || String(code).toUpperCase().indexOf('AVP1') === 0) {
      return { ok: false, reason: 'nocode' };
    }
    if (!isAppKeyConfigured()) return { ok: false, reason: 'appkey' };
    const now = serverNow();
    if (s.reverifyAt && (now - s.reverifyAt) < CONFIG.REVERIFY_MIN_MS) {
      return { ok: false, reason: 'throttled' };
    }
    await saveState({ reverifyAt: now });
    const r = await activate(code);
    if (r && r.ok) {
      return { ok: true, msg: '已自动恢复在线授权', state: r.state || await getStatus() };
    }
    const reason = (r && r.reason) || 'failed';
    // 只有服务端明确判「授权已到期（410）」才撤销。
    // 其余失败一律保持离线可用、下次再试：卡密可能在后台被改名/迁移/重建、
    // 设备变更待审核 423、限流 429、验签模式或网络抖动都可能导致激活失败，
    // 不能因为一次"补救请求"没成就把已付费用户踢下线。
    // 真正的停用/到期由心跳的 403/410 权威同步，那条路径一直有效。
    if (reason === 'expired') {
      await saveState({
        revoked: true,
        revokedReason: 'expired',
        revokedMsg: (r && r.msg) || '授权已到期，请联系作者续费'
      });
      return { ok: false, reason: 'revoked', msg: (r && r.msg) || '' };
    }
    return { ok: false, reason: reason, msg: (r && r.msg) || '' };
  }

  /** 一次心跳。返回 { ok, state, changed }；网络失败不立即判失效，由本地期限状态机接管 */
  async function heartbeat() {
    const E = env();
    const s = await loadState();
    if (!s.token) return { ok: false, msg: '尚未激活', state: await getStatus(), changed: false };
    const mode = s.signMode || CONFIG.SIGN_MODE;
    const body = signedBody({ token: s.token }, { token: s.token }, mode);
    let r = await post('heartbeat.php', body);

    if (r.code === 401) {
      const rf = await refresh();
      if (rf.ok) {
        const s2 = await loadState();
        r = await post('heartbeat.php', signedBody({ token: s2.token }, { token: s2.token }, mode));
      } else if (rf.code === 401 || rf.code === 403 || rf.code === 410) {
        // 刷新令牌也过期/作废（常见于连续断网数天后）：静默重新激活，
        // 不让用户重新输入卡密。网络类失败（code -1）不动，等下次联网即可。
        const rv = await reverify();
        if (rv.ok) {
          const s3 = await loadState();
          r = await post('heartbeat.php',
            signedBody({ token: s3.token }, { token: s3.token }, s3.signMode || mode));
        }
      }
    }

    if (r.code === 403 || r.code === 410) {
      await saveState({
        revoked: true,
        revokedReason: r.code === 410 ? 'expired' : 'banned',
        revokedMsg: r.code === 410 ? '授权已到期，请联系作者续费' : '授权已被后台停用，请联系作者'
      });
      return { ok: false, msg: errMsg(r, '授权已失效'), state: await getStatus(), changed: true };
    }

    if (r.code !== 200) {
      // v2.2.6：老版本升级后 state 里还没有时间偏移、或本机时钟后来漂了，
      // 心跳也会被判「请求已过期」。此时强制 init.php 同步一次服务器时间，
      // 下一拍（5 秒后）就能正常带回服务端状态；不撤销授权、不动 lastOkAt。
      if (isClockSkewResponse(r)) {
        try { await getPublicKey(true); } catch (e) {}
      }
      // 429 过频 / 网络异常：不动 lastOkAt，宽限计时自然推进
      return { ok: false, msg: errMsg(r, '心跳失败'), state: await getStatus(), changed: false };
    }

    const d = r.data || {};
    // v2.2.5 ①（续）：这里不再无条件写 revoked:false。一次 200 心跳只证明这条 token
    // 还能被服务端接受，不等于「到期标记应当清除」；若 heartbeat.php 对过期卡仍返回
    // 200，旧写法会把 410 刚写下的停用状态立刻抹掉，到期永远禁不掉。
    const patch = {
      lastOkAt: serverNow(),
      reverifyAt: 0,
      cloud: d.cloud || s.cloud || null
    };
    // 每次成功心跳都顺带校准服务器时间，长期开机 / 时钟漂移也不会失准
    if (d.server_time != null) {
      patch.serverTimeOffset = syncServerTime(d.server_time, E.now());
      patch.serverTimeAt = E.now();
    }
    const exp = parseExpire(d);
    if (exp) patch.expireAt = exp;
    if (d.remain_seconds) patch.remainDays = Math.ceil(Number(d.remain_seconds) / 86400);

    // 仅在服务端明确「已解封 / 已续期」时解除停用：
    //   - banned（403 强制下线）：后台解封后本次 200 即自动恢复（最多等 1 分钟降频窗口）；
    //   - expired（410 到期）：必须给出明确晚于本地旧期限的 expire_time 才算续费；
    //     remain_seconds 每次心跳都会重算，不能作为续费依据。
    //   - 其它未知撤销原因：保守保留，等用户重新激活 / reverify() 的 activate 成功响应。
    let explicitExpiry = 0;
    if (d.expire_time) {
      const ms = Date.parse(String(d.expire_time).replace(' ', 'T'));
      if (!isNaN(ms)) explicitExpiry = ms;
    }
    const renewed = explicitExpiry > serverNow() &&
      explicitExpiry > (s.expireAt || 0) + CONFIG.EXPIRE_VERIFY_GRACE_MS;
    if (s.revoked && (s.revokedReason === 'banned' ||
        (s.revokedReason === 'expired' && renewed))) {
      Object.assign(patch, { revoked: false, revokedReason: '', revokedMsg: '' });
    }
    await saveState(patch);
    return { ok: true, msg: '在线', state: await getStatus(), changed: true };
  }

  /** 启动/唤醒时调用：会话不新鲜就刷新令牌并补一次心跳 */
  async function ensureSession() {
    const E = env();
    const s = await loadState();
    if (!s.token) return { ok: false, state: await getStatus() };
    const now = serverNow();
    const stale = (now - (s.lastOkAt || 0)) > CONFIG.ONLINE_FRESH_MS;
    const nearExpiry = s.expireAt && (s.expireAt - now < 60 * 60 * 1000);
    if (!stale && !nearExpiry) return { ok: true, state: await getStatus(), fresh: true };
    if (nearExpiry) await refresh();
    return heartbeat();
  }

  async function clear() {
    const s = await loadState();
    // 保留 deviceId（重装/清授权不应改变设备指纹，防止刷试用）
    await env().storage.set(CONFIG.STATE_KEY, {
      deviceId: s.deviceId || '',
      signMode: s.signMode || CONFIG.SIGN_MODE
    });
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync) {
        chrome.storage.sync.set({ licenseKey: '' });
      }
    } catch (e) {}
    return getStatus();
  }

  /**
   * 试用（每设备一次）。v2.2.7：弹窗与页面提示卡提供入口，服务端是否开放、
   * 试用时长、每设备一次的限制都由 trial.php 决定，客户端不自行判断。
   * 与 activate 一致：先 init.php 校准服务器时间，签名模式自适应，时间差错误自动重试。
   */
  async function trial() {
    if (!isAppKeyConfigured()) return { ok: false, msg: '插件尚未配置 AppKey', reason: 'appkey' };
    let publicKey;
    try { publicKey = await getPublicKey(); }
    catch (e) { return { ok: false, msg: e.message, reason: 'network' }; }
    const fp = await buildFingerprint();
    const s0 = await loadState();
    let mode = s0.signMode || CONFIG.SIGN_MODE;

    const doTrial = async (signMode) => {
      const inner = signedBody(
        { app_key: CONFIG.APP_KEY },
        { fingerprint: { final: fp.final, components: fp.components }, device_info: deviceInfo() },
        signMode
      );
      let data;
      try { data = rsaEncryptPkcs1(publicKey, JSON.stringify(inner)); }
      catch (e) { return { code: -1, message: 'RSA 加密失败：' + e.message }; }
      return post('trial.php', { app_key: CONFIG.APP_KEY, data: data });
    };

    let r = await doTrial(mode);
    // v2.2.6 时间校准在这条链路上同样生效，遇到时间差错误强制重新 init 后重试一次
    if (isClockSkewResponse(r)) {
      try { publicKey = await getPublicKey(true); } catch (e) { /* 原公钥仍可用 */ }
      r = await doTrial(mode);
    }
    // 文档两种签名写法矛盾：疑似验签问题时自动换另一种再试一次
    if (r.code !== 200 && (r.code === 400 || r.code === 401 || /签名|sign/i.test(errMsg(r, '')))) {
      const alt = mode === 'values' ? 'kv' : 'values';
      const r2 = await doTrial(alt);
      if (r2.code === 200) { r = r2; mode = alt; await saveState({ signMode: alt }); }
    }

    if (r.code !== 200 || !r.data || !r.data.token) {
      const msg = errMsg(r, '试用申请失败');
      if (isClockSkewResponse(r)) {
        return { ok: false, reason: 'clock-skew',
          msg: '本机时间与授权服务器不一致（已自动校准重试仍未通过）：' + msg +
            '。请在系统设置里开启「自动设置时间」后重试' };
      }
      // 未开放试用 / 应用被停用：给出可执行的说明，不要让用户对着英文错误码猜
      if (r.code === 403 || /未开启|未开放|不允许|关闭试用|禁用试用/i.test(msg)) {
        return { ok: false, msg: '当前未开放试用：' + msg, reason: 'trial-disabled' };
      }
      if (r.code === 409 || r.code === 423 ||
          /已试用|试用过|只能试用一次|重复申请|已领取|已申请/i.test(msg)) {
        return { ok: false, msg: '该设备已申请过试用：' + msg, reason: 'trial-used' };
      }
      if (r.code === 429) return { ok: false, msg: '操作过于频繁，请稍后再试', reason: 'ratelimit' };
      if (r.code === 410) return { ok: false, msg: '卡密或应用已过期：' + msg, reason: 'expired' };
      return { ok: false, msg: msg, reason: r.code < 0 ? 'network' : 'server' };
    }
    const d = r.data;
    await saveState({
      token: d.token, refreshToken: d.refresh_token || '', machineCode: fp.final,
      deviceId: fp.deviceId, expireAt: parseExpire(d), lastOkAt: serverNow(),
      revoked: false, revokedReason: '', revokedMsg: '', activatedAt: serverNow(),
      signMode: mode, isTrial: true
    });
    return { ok: true, msg: '试用已开通', state: await getStatus() };
  }

  return {
    CONFIG, configure, isAppKeyConfigured,
    calcSign, rsaEncryptPkcs1, parsePublicKey, buildFingerprint, deviceInfo,
    computeStatus, localLicenseValidity, sha256Hex,
    getStatus, getPublicKey, activate, heartbeat, refresh, reverify, ensureSession, trial, clear,
    loadState, saveState, fmtDateMs, serverNow, syncServerTime, isClockSkewResponse
  };
});

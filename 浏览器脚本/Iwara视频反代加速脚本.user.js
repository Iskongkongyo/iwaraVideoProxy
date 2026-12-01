// ==UserScript==
// @name         Iwara 视频反代加速播放
// @namespace    https://github.com/Iskongkongyo/iwaraVideoProxy
// @version      1.3.6
// @description  在 Iwara 原生播放器中切换官方/反代线路，支持 MSE、Range 和 Seek，并可用 4K 按钮开启 Anime4K 实时渲染。
// @author       流萤可爱捏
// @match        https://www.iwara.tv/*
// @match        https://www.iwara.ai/*
// @match        https://iwara.tv/*
// @match        https://iwara.ai/*
// @require      https://cdn.jsdelivr.net/npm/mp4box@0.5.2/dist/mp4box.all.min.js
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      ss.ixq.pp.ua
// @connect      ss.iys.pp.ua
// @connect      iww.de5.net
// @connect      22335-agqydboltcngwl3mybgo4doycy.instabox.tech
// @sandbox      raw
// @run-at       document-idle
// @icon      data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAUEBAQEAwUEBAQGBQUGCA0ICAcHCBALDAkNExAUExIQEhIUFx0ZFBYcFhISGiMaHB4fISEhFBkkJyQgJh0gISD/2wBDAQUGBggHCA8ICA8gFRIVICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICD/wAARCABAAEADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD7LoorC17XpdLsoorO08/Vr2UwWdrI20OwyS7EZ2xqo3MfTjqQCAX9S1fStHgWfVdQt7KNjtUzSBdx9BnqfYVgD4ieGJYXmspL6+jXPz29hMyHHX59oXj61mG3t9BZtSvdQhudZmQm41e+IRYYx12gnEUYJwsYIyTyScmuF1j41/CzTrlllvbjxBeodrz2dkGDEHjLHarYPTrUOXYtRuenQ+PtDktheT2mrWVn/FdXemzRRJ/vMVwB/tH5feuohmgubeO4t5UmhlUOkkbBldTyCCOCK+etO/aJ8Fi+QTz61DbuwV2vbVWMWf4g8bHgdwR06Hse/m0268PsfEXgm8ijspF+0XGlM2bK6Ujd5kWAfJYg53J8pzkqeTQpdwcGj0qivO/EHiGDVvAyPoWoXenanqF7Fbp5ZxPayo4eVWHI+VEcnqrDHUMM9R4T1efXPCtnqF2ipd/PDcKn3fNjdo3I9iykj2IpxlfR7kdbGrdZFuX81YlT5mZm2gADnJ7Vw2m202veIZPFl67m0aFLbTLZgV/cg7mnYesjbSF7KiE8nA2fGMsMlpYaTczCK0v5yLticD7PHG0sgJ9GCBT7Map+GNWOtaPDrRJ23rCeND0jjIBQD/gJBPuTWbilJy7lI8Pux4h+I/xk8UW9tZXF54f0snT4pNwSCGSMEM29gRu37idoZsccA1s6P+zF4YhzP4k8SXt47fN5FoRCi+24hnb65FdVqcgfwDD4S01o7KbVY5IHmB2+UjfNcS9ufn27s8tIK6bw1rA1PQ7MSlY7xLdfNizyCv7tjj0Dqw/D3pJq5r7OUVzrr+hxx+Afwmkglgj0y886FtjMuoTbuRkHk46H0rq/B+ixeFNOfwnbXVxc2NgFksmumDyJC+f3ZIAyFYMBx0IHauV8TeObLwf43W51DWre30ya2aO4tpZFVjIkgO6PP3nCyAlP4l6cgZ67TNX0/WdRs9X0q/ttQsrmxcJcWzhkcB0I+h5PB5FHNccoSSTezOTks00L4x20ETNCup6e6Wbuu6GNhKisSOnmBdsa56rsHatrwrpEenfEVrXT7+9u47G0uDePcTmQI80quiYB2qxIkcjAIyM8EV57+0fYrd+BEvjIyHTpobpXB+4C/lP+B3oceqCvTfgto1/oXwd0Oy1XTn06/ZHmmgcgsC7swJH8OQQdpyV6HkVcaf8Ay8v8jCW5e+Imj32qaLbGwtJLtxKbaaKPG7yJ1MMrDJH3Q+76Ke9ct4T1qytrW30aS6jjKy/Y7cn5BK8a4ULns8aLIv8AeBOOldt4u1VILMaUk/kvdITNLnHkw5wx/wB5s7VHXJJHSvJZ9PtfFvju7i1GB9P0vSjBaqSdm5kHmnevbG9QAeVAP3SxwTLp2vZmB4q+EzeLPHt5fa9rM80NtcAWliGWOGKzcBwcn1k81Sf7yr6iuq8H/Ca70jSVl0XWpLG6tLyU27SsZYjFJ5ZYdc4wuCo+VioyMjdVbxBqNx4e1221GTXHutL0kG4VbqXbuQ5Ur54UyFTgfKdwbjPQVb0L9oDwxrqywx6NqtjcWitNLHNPbxgRqDucl3GVUDJGMjg4pRlePJb/ADOyVRtXT/y+4i8U/CS11PWdU1HX7s3rXkKn7T5bokeAoJVF3BSFjUEk85B4AxWP8NdL8JeF/Ez2Xhm68ybV7WELBDKJFjSJN09yeflWWQBVHfG4DBrauPjM17r1z4Ss9DFjfwIv73U7hbkPuXdgCElWbac7S447cGsvRtJ1CDXrrV5L0W9rfGO2nvLe3WKcJ3VXHyxqX2/dXIAGCDkknJuKj0QlUUVru/PfsZPxi8QR+INH8S+E9NjW4uIYo4mIcEMIy1xcAAdCixqPdmAr1X4D60dd+CehXEupS6hcW6vazSSjlWRiNoPdQNuD3GK5n+xLDQvFurfY9Lt7MX9nby294i8wNCQux8/8sw4jYn1kO7Ocj2LRbtL/AEW3vIkESSrkRBdvlHoUPuCCK0g/dscc2m9DhviWLzSbjTPEGnT26XUk8dnGbgZWJzvxLg8NtRpDj1C++eDj13R4IfsNpqNv5aFjJLLcKXlcklmJJ5JYks3ck177eWNjqNv9n1Czgu4chvLnjDrkdDg8VAuiaKqhV0iyVVGABbpgD06UNJ7ka9D5V8Y3UvjO7sPCfh64glm1F0haRmBjESnkv2wzkAA+nqQDXh8K6H4e8U/bPEl1Yz6qs8Xk6MGWNLaJG/fToHbc23aRlsAh2+UYBH0vq3w98K6zqAvrnTzFKYfs8gtpDCs0W7dscLjIzk+tXF8FeD1WJV8MaWBEwdf9FTO4DGSccnHrUSppxaQ1Od9dvI+fvEtl4R1jVTpehPb6TqccUmoQ3Ej+VmdOPMKDGSudhGNxD4A+bNaNp410m50WGKLUEtLaVY/Ps7q4jys2cSDr0BOPwr3G88G+FL8H7R4esN5xiWOFY5Fx0w64Yfga0rfS9NtLSG0trGCOCBBHGgQYVQMAflUUqMacVHe39dROUm9WfPN1qkuopeWcet2t1bxSv9jfzVEkS/ZvMaMuD+8iJUxuDyBKgyeK9w8EK58EaZdSAK17H9tKBshPNJkC574DAZ74rTutF0a9CC80myudgIXzYEfbnrjI4q8qqiBEUKqjAAGABWyVg1P/2Q==
// @noframes
// @license MIT
// @downloadURL https://update.greasyfork.org/scripts/603553/Iwara%20%E8%A7%86%E9%A2%91%E5%8F%8D%E4%BB%A3%E5%8A%A0%E9%80%9F%E6%92%AD%E6%94%BE.user.js
// @updateURL https://update.greasyfork.org/scripts/603553/Iwara%20%E8%A7%86%E9%A2%91%E5%8F%8D%E4%BB%A3%E5%8A%A0%E9%80%9F%E6%92%AD%E6%94%BE.meta.js
// ==/UserScript==

(function () {
  'use strict';

  /* ============================== 配置 ============================== */

  const SOURCES = [
    { key: 'official',     host: null,           label: '官方线路',     buttonLabel: '官方' },
    { key: 'ss.ixq.pp.ua', host: 'ss.ixq.pp.ua', label: '线路① ixq',   buttonLabel: '源①' },
    { key: 'ss.iys.pp.ua', host: 'ss.iys.pp.ua', label: '线路② iys',   buttonLabel: '源②' },
    { key: 'iww.de5.net',  host: 'iww.de5.net',  label: '线路③ iww',   buttonLabel: '源③' },
    { key: 'insrabox',  host: '22335-agqydboltcngwl3mybgo4doycy.instabox.tech',  label: '线路④ insrabox',   buttonLabel: '源④' },
  ];

  const STORE_KEY = 'iwaraSourceKey';
  const STORE_4K_KEY = 'iwara4kAlways';
  const CHUNK_BYTES = 2 * 1024 * 1024;
  const SEEK_CHUNK_BYTES = 2 * 1024 * 1024;
  const AHEAD_SECONDS = 60;
  const BEHIND_SECONDS = 120;
  const FIRST_CHUNK_BYTES = 1024 * 1024;
  const FIRST_SEGMENT_TIMEOUT_MS = 60_000;
  const SEEK_BUFFER_TIMEOUT_MS = 45_000;
  const MAX_QUEUE = 6;
  const RANGE_TIMEOUT_MS = 35_000;
  const METADATA_TIMEOUT_MS = 25_000;
  const NATIVE_STALL_TIMEOUT_MS = 35_000;
  const MAX_METADATA_BOX_BYTES = 64 * 1024 * 1024;
  const MAX_METADATA_BOXES = 16;
  const MAX_FALLBACK_BYTES = 800 * 1024 * 1024;

  /* ============================== 工具 ============================== */

  const log = (...args) => {
    try { console.debug('[IwaraSource]', ...args); } catch (_) { }
  };

  function getMP4BoxLibrary() {
    // @require 通常会把 MP4Box 暴露为全局变量；不同脚本管理器/沙箱下 window 属性可能不同。
    try {
      if (typeof MP4Box !== 'undefined' && MP4Box && typeof MP4Box.createFile === 'function') return MP4Box;
    } catch (_) { }
    try {
      if (window.MP4Box && typeof window.MP4Box.createFile === 'function') return window.MP4Box;
    } catch (_) { }
    return null;
  }

  function getSourceByKey(key) {
    return SOURCES.find(source => source.key === key) || SOURCES[0];
  }

  function getSavedKey() {
    try { return getSourceByKey(GM_getValue(STORE_KEY, 'official')).key; }
    catch (_) { return 'official'; }
  }

  function saveKey(key) {
    try { GM_setValue(STORE_KEY, key); } catch (_) { }
  }

  function getSaved4k() {
    try { return GM_getValue(STORE_4K_KEY, false) === true; }
    catch (_) { return false; }
  }

  function normalizeOfficial(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return '';
    const value = raw.trim();
    if (value.startsWith('//')) return 'https:' + value;
    try { return new URL(value, location.href).href; }
    catch (_) { return ''; }
  }

  function isOfficialMediaUrl(value) {
    try {
      const url = new URL(value);
      return /^https?:$/.test(url.protocol) &&
        /^[a-z0-9-]+\.iwara\.tv$/i.test(url.hostname) &&
        url.pathname === '/view' && !!url.search;
    } catch (_) { return false; }
  }

  // worker.js 会先由 URLSearchParams 解码一次，再显式 decodeURIComponent 一次，因此这里双重编码，
  // 避免官方 URL 自身含有 %2F、%3D 等转义参数时被 Worker 过度解码。
  function buildProxyUrl(host, officialUrl) {
    return 'https://' + host + '/view?url=' + encodeURIComponent(encodeURIComponent(officialUrl));
  }

  function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function revokeLater(url, wait = 10_000) {
    if (!url) return;
    setTimeout(() => {
      try { URL.revokeObjectURL(url); } catch (_) { }
    }, wait);
  }

  function parseContentRange(headers) {
    const match = /content-range\s*:\s*bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(headers || '');
    if (!match) return null;
    return {
      start: Number(match[1]),
      end: Number(match[2]),
      total: match[3] === '*' ? null : Number(match[3]),
    };
  }

  function abortError() {
    const error = new Error('aborted');
    error.aborted = true;
    return error;
  }

  // 独立计时/取消：部分移动端管理器不会可靠触发 ontimeout/onabort。
  // 不依赖底层回调来结束等待，迟到回调也不能再覆盖新线路。
  function gmRequest(options) {
    let xhr = null;
    let settled = false;
    let timer = null;
    let finish;
    const abortTransport = () => {
      try { if (xhr && typeof xhr.abort === 'function') xhr.abort(); } catch (_) { }
    };
    const promise = new Promise((resolve, reject) => {
      finish = (error, response) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error); else resolve(response);
      };
      const timeout = Math.max(1, Number(options.timeout) || RANGE_TIMEOUT_MS);
      timer = setTimeout(() => {
        finish(new Error('请求超时（脚本独立计时）'));
        abortTransport();
      }, timeout);
      try {
        xhr = GM_xmlhttpRequest(Object.assign({}, options, {
          onload: response => finish(null, response),
          onerror: () => finish(new Error('网络错误')),
          ontimeout: () => finish(new Error('请求超时')),
          onabort: () => finish(abortError()),
          onprogress: response => {
            if (settled || !options.onprogress) return;
            try { options.onprogress(response); }
            catch (error) { finish(error); abortTransport(); }
          },
        }));
      } catch (error) { finish(error); }
    });
    return {
      promise,
      abort() { finish(abortError()); abortTransport(); },
    };
  }

  function nativeArrayBuffer(value) {
    // MP4Box 与请求响应可能来自不同 realm，复制到本脚本的 ArrayBuffer。
    let bytes;
    if (Object.prototype.toString.call(value) === '[object ArrayBuffer]') {
      bytes = new Uint8Array(value);
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    } else {
      throw new Error('响应不是 ArrayBuffer；请检查移动端脚本管理器的二进制请求支持');
    }
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return copy.buffer;
  }

  function mediaSourceConstructor() {
    if (typeof MediaSource === 'function') return MediaSource;
    if (typeof ManagedMediaSource === 'function') return ManagedMediaSource;
    return null;
  }

  function prepareMediaElement(player) {
    const video = player.el() && player.el().querySelector('video');
    if (video) {
      video.playsInline = true;
      video.setAttribute('playsinline', '');
      video.setAttribute('webkit-playsinline', '');
      video.preload = 'auto';
    }
    try { if (typeof player.preload === 'function') player.preload('auto'); } catch (_) { }
    return video;
  }

  function tryPlay(player, onBlocked = () => { }) {
    const failed = error => {
      if (error && error.name === 'NotAllowedError') onBlocked();
      else log('播放请求未完成', error && error.message || error);
    };
    try {
      const result = player.play();
      // 部分旧版 Video.js/移动端 Tech 的 play() 不返回 Promise。
      if (result && typeof result.catch === 'function') result.catch(failed);
    } catch (error) { failed(error); }
  }

  /**
   * mp4box 0.5.2 的 ISOFile.seek(time, useRap) 返回的是 { offset, time } 对象，
   * 不是字节偏移数值。旧版脚本把返回值直接当 number 用 Number.isFinite() 校验，
   * 于是只要起播位置 > 0.5 秒（切线路、切清晰度、带进度接管）或拖动到未缓冲区间，
   * 就必然抛错并回退整段下载。这里统一提取 .offset。
   */
  function mp4boxSeekOffset(mp4boxFile, time) {
    const result = mp4boxFile.seek(Math.max(0, Number(time) || 0), true);
    const offset = (result && typeof result === 'object') ? result.offset : result;
    if (!Number.isFinite(offset) || offset < 0) throw new Error('MP4Box 无法计算目标时间对应的偏移');
    return offset;
  }

  /**
   * 发送一个严格的 HTTP Range 请求。
   * Worker 已验证会把 Range 转发给 Iwara；这里拒绝静默退化成 200 全量响应，避免误把整段文件当作分块。
   */
  function gmRange(url, start, end, timeoutMs = RANGE_TIMEOUT_MS) {
    const request = gmRequest({
      method: 'GET', url,
      headers: { Range: 'bytes=' + start + '-' + end },
      responseType: 'arraybuffer', timeout: timeoutMs,
    });
    const promise = request.promise.then(response => {
      if (response.status !== 206) {
        const error = new Error(response.status === 200
          ? '上游没有正确响应 Range（HTTP 200）'
          : 'HTTP ' + response.status);
        error.status = response.status;
        error.responseHeaders = response.responseHeaders || '';
        throw error;
      }
      const buf = nativeArrayBuffer(response.response);
      const range = parseContentRange(response.responseHeaders);
      if (!range) {
        throw new Error('Range 响应缺少 Content-Range');
      }
      if (range.start !== start || range.end < range.start || range.end > end) {
        throw new Error('Range 响应区间不匹配');
      }
      if (range.total !== null && (!Number.isSafeInteger(range.total) || range.total <= 0 || range.end >= range.total)) {
        throw new Error('Range 响应总长度无效');
      }
      const expectedEnd = range.total === null ? end : Math.min(end, range.total - 1);
      if (range.end !== expectedEnd) {
        throw new Error('Range 响应区间不完整');
      }
      const expectedLength = range.end - range.start + 1;
      if (buf.byteLength !== expectedLength) {
        throw new Error('Range 响应长度与 Content-Range 不一致');
      }
      return { buf, total: range.total, start: range.start, end: range.end };
    });
    return { promise, abort: request.abort };
  }

  function readUint64(view, offset) {
    const high = view.getUint32(offset);
    const low = view.getUint32(offset + 4);
    const value = high * 0x100000000 + low;
    if (!Number.isSafeInteger(value)) throw new Error('MP4 box 长度超出安全整数范围');
    return value;
  }

  /* ============================== 状态浮层 ============================== */

  const layer = {
    el: null,
    hideTimer: null,

    ensure(playerEl) {
      if (this.el && this.el.isConnected && this.el.parentElement === playerEl) return;
      this.destroy();
      const el = document.createElement('div');
      el.className = 'iwsrc-status-layer';
      el.setAttribute('role', 'status');
      el.style.cssText = [
        'position:absolute', 'top:10px', 'right:12px', 'z-index:60',
        'background:rgba(20,20,28,.78)', 'color:#fff',
        'padding:4px 10px', 'border-radius:6px',
        'font:12px/1.6 monospace', 'pointer-events:none',
        'max-width:65%', 'white-space:nowrap', 'overflow:hidden', 'text-overflow:ellipsis',
        'transition:opacity .35s', 'opacity:0',
      ].join(';');
      playerEl.appendChild(el);
      this.el = el;
    },

    show(message, sticky = false, durationMs = 2800) {
      if (!this.el) return;
      this.el.textContent = message;
      this.el.style.opacity = '1';
      clearTimeout(this.hideTimer);
      if (!sticky) {
        this.hideTimer = setTimeout(() => {
          if (this.el) this.el.style.opacity = '0';
        }, Math.max(300, Number(durationMs) || 2800));
      }
    },

    hide() {
      if (!this.el) return;
      clearTimeout(this.hideTimer);
      this.el.style.opacity = '0';
    },

    destroy() {
      clearTimeout(this.hideTimer);
      if (this.el && this.el.isConnected) this.el.remove();
      this.el = null;
    },
  };

  /* ============================== MSE 流式代理 ============================== */

  class MseProxy {
    constructor(player, proxyHost, officialUrl, hooks = {}) {
      this.p = player;
      this.v = player.el() && player.el().querySelector('video');
      this.proxyHost = proxyHost;
      this.officialUrl = officialUrl;
      this.url = buildProxyUrl(proxyHost, officialUrl);
      this.onStatus = hooks.onStatus || (() => { });
      this.onFatal = hooks.onFatal || (() => { });

      const lib = getMP4BoxLibrary();
      this.mp4box = lib ? lib.createFile() : null;

      this.dead = false;
      this.ms = null;
      this.blobUrl = null;
      this.sbMap = new Map();
      this.total = null;
      this.feedPos = 0;
      this.fetching = null;
      this.pumpGen = 0;
      this.startedAt = 0;
      this.autoPlay = false;
      this.seekDebounce = null;
      this.seekSequence = 0;
      this._seekHandler = null;
      this.trackInfo = null;
      this.duration = 0;
      this._fatalSent = false;
      this.cancelOpen = null;
      this.remotePlaybackState = null;
      this.playbackReady = false;
      this.managed = false;
      this.managedStreaming = true;
      this.managedCleanup = [];
      this.managedEvicted = [];
      this.managedRecoveryTimer = null;
      this.managedRecovering = false;
    }

    async start(startTime = 0) {
      if (!this.mp4box) throw new Error('MP4Box 未加载，请检查油猴 @require');
      if (!this.v) throw new Error('未找到原生 video 元素');
      const Source = mediaSourceConstructor();
      if (!Source) throw new Error('当前浏览器不支持 MSE/ManagedMediaSource');

      this.startedAt = Math.max(0, Number(startTime) || 0);
      this.autoPlay = !this.p.paused() || !!this.p.autoplay();
      this.v = prepareMediaElement(this.p);

      // iPhone 的 ManagedMediaSource 需要 AirPlay 备选地址或禁用远程播放。
      // 只在本次代理期间禁用，停止后恢复原值。
      if (typeof ManagedMediaSource === 'function' && Source === ManagedMediaSource) {
        this.managed = true;
        this.remotePlaybackState = {
          video: this.v, disabled: this.v.disableRemotePlayback,
          attribute: this.v.getAttribute('disableRemotePlayback'),
        };
        this.v.disableRemotePlayback = true;
        this.v.setAttribute('disableRemotePlayback', '');
      }

      // 先建立 MSE，再解析 MP4 元数据；媒体数据只会在 mp4box.start() 后请求，避免首块样本被丢弃。
      this.onStatus('初始化媒体引擎…', { sticky: true });
      const ms = this.ms = new Source();
      if (this.managed) this._watchManagedSource(ms);
      this.blobUrl = URL.createObjectURL(ms);
      const opened = new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          ms.removeEventListener('sourceopen', onOpen);
          ms.removeEventListener('error', onError);
          this.cancelOpen = null;
          if (error) reject(error); else resolve();
        };
        const onOpen = () => finish();
        const onError = () => finish(new Error('MediaSource 打开失败'));
        const timer = setTimeout(() => finish(new Error('MediaSource sourceopen 超时')), 10_000);
        ms.addEventListener('sourceopen', onOpen, { once: true });
        ms.addEventListener('error', onError, { once: true });
        this.cancelOpen = () => finish(abortError());
      });
      opened.catch(() => { });
      try {
        this.p.src({ src: this.blobUrl, type: 'video/mp4' });
        if (typeof this.p.load === 'function') this.p.load();
        // 在线路点击的同步调用栈里发起播放，避免等网络请求完成才丢失用户激活。
        if (this.autoPlay) tryPlay(this.p, () => {
          if (!this.dead) this.onStatus('请点播放器 ▶ 继续加载', { sticky: true });
        });
      } catch (error) {
        if (this.cancelOpen) this.cancelOpen();
        throw error;
      }
      await opened;
      if (this.dead) throw new Error('aborted');

      // 只下载 ftyp/moov 等元数据盒，不把 moov 后面的 mdat 样本提前交给尚未 start 的 MP4Box。
      this.onStatus('读取 MP4 元数据…', { sticky: true });
      const info = await this._loadMoov();
      if (this.dead) throw new Error('aborted');

      const videoTrack = info.tracks.find(track => track.video);
      const audioTrack = info.tracks.find(track => track.audio);
      if (!videoTrack) throw new Error('MP4 中没有视频轨');
      if (!videoTrack.codec) throw new Error('无法识别视频编码格式');
      this.trackInfo = { video: videoTrack, audio: audioTrack };
      this.duration = info.timescale ? info.duration / info.timescale : 0;
      if (this.duration > 0 && this.startedAt >= this.duration) this.startedAt = 0;

      const videoMime = 'video/mp4; codecs="' + videoTrack.codec + '"';
      if (Source.isTypeSupported && !Source.isTypeSupported(videoMime)) {
        throw new Error('浏览器不支持视频编码：' + videoTrack.codec);
      }
      const videoBuffer = ms.addSourceBuffer(videoMime);
      this.sbMap.set(videoTrack.id, {
        trackId: videoTrack.id, kind: 'video', sb: videoBuffer,
        queue: [], busy: false, count: 0,
      });

      if (audioTrack) {
        if (!audioTrack.codec) throw new Error('无法识别音频编码格式');
        const audioMime = 'audio/mp4; codecs="' + audioTrack.codec + '"';
        if (Source.isTypeSupported && !Source.isTypeSupported(audioMime)) {
          throw new Error('浏览器不支持音频编码：' + audioTrack.codec);
        }
        const audioBuffer = ms.addSourceBuffer(audioMime);
        this.sbMap.set(audioTrack.id, {
          trackId: audioTrack.id, kind: 'audio', sb: audioBuffer,
          queue: [], busy: false, count: 0,
        });
      }

      if (this.managed) {
        this.sbMap.forEach(cell => {
          const onChange = event => {
            const removed = event.removedRanges;
            if (this.dead || !removed) return;
            const current = this.playbackReady ? this.v.currentTime : this.startedAt;
            for (let i = 0; i < removed.length; i++) {
              // 忽略自己清理的已播内容，只记录仍需播放的区间。
              if (removed.end(i) > current + 0.05) {
                this.managedEvicted.push({ cell, start: removed.start(i), end: removed.end(i) });
              }
            }
            this._scheduleManagedRecovery();
          };
          cell.sb.addEventListener('bufferedchange', onChange);
          this.managedCleanup.push(() => cell.sb.removeEventListener('bufferedchange', onChange));
        });
      }

      this.mp4box.setSegmentOptions(videoTrack.id, videoTrack.id, { nbSamples: 24 });
      if (audioTrack) this.mp4box.setSegmentOptions(audioTrack.id, audioTrack.id, { nbSamples: 96 });

      this.mp4box.onSegment = (id, user, buffer, sampleNumber, isLast) => {
        const cell = this.sbMap.get(user);
        if (!cell || this.dead) return;
        cell.queue.push({ buffer, sampleNumber, isLast, init: false });
        this._drain(cell);
      };

      const initSegments = this.mp4box.initializeSegmentation();
      if (!Array.isArray(initSegments)) {
        throw new Error('MP4Box 初始化分片接口不兼容，请确认使用 mp4box 0.5.2');
      }
      for (const segment of initSegments) {
        const cell = this.sbMap.get(segment.id);
        if (!cell) continue;
        const ok = await this._append(cell, segment.buffer);
        if (!ok) throw new Error('MSE 初始化分片追加失败');
      }

      try {
        if (this.duration > 0) ms.duration = this.duration;
      } catch (_) { }

      this.mp4box.start();

      let startOffset = this.feedPos;
      if (this.startedAt > 0.5) {
        if (typeof this.mp4box.seek !== 'function') throw new Error('当前 MP4Box 版本不支持按时间定位');
        try {
          startOffset = mp4boxSeekOffset(this.mp4box, this.startedAt);
        } catch (_) {
          throw new Error('无法计算起播位置');
        }
      }

      this._seekHandler = () => this._onSeeking();
      this.p.on('seeking', this._seekHandler);

      this._pumpFrom(startOffset).catch(error => this._fatal(error));
      this.onStatus('缓冲首个可播放分片…', { sticky: true });
      await this._waitForFirstSegments(this.startedAt);
      if (this.dead) return;

      if (this.startedAt > 0.1) this.p.currentTime(this.startedAt);
      this.playbackReady = true;
      if (this.managed) this._scheduleManagedRecovery();
      this.onStatus(this.p.paused() ? '已连接 · 请点播放器 ▶ 播放' : '边下边播 · ' + this.proxyHost);
      if (this.autoPlay) tryPlay(this.p, () => {
        if (!this.dead) this.onStatus('已连接 · 请点播放器 ▶ 播放', { sticky: true });
      });
    }

    stop() {
      if (this.dead) return;
      this.dead = true;
      this.pumpGen++;
      clearTimeout(this.seekDebounce);
      this.seekSequence++;
      clearTimeout(this.managedRecoveryTimer);
      this.managedRecoveryTimer = null;
      this.managedCleanup.forEach(cleanup => { try { cleanup(); } catch (_) { } });
      this.managedCleanup.length = 0;
      this.managedEvicted.length = 0;
      if (this.cancelOpen) this.cancelOpen();
      if (this.remotePlaybackState) {
        const state = this.remotePlaybackState;
        try {
          state.video.disableRemotePlayback = state.disabled;
          if (state.attribute === null) state.video.removeAttribute('disableRemotePlayback');
          else state.video.setAttribute('disableRemotePlayback', state.attribute);
        } catch (_) { }
        this.remotePlaybackState = null;
      }
      try { this.mp4box && this.mp4box.stop(); } catch (_) { }
      try {
        if (this.mp4box) {
          this.mp4box.onSegment = null;
          this.mp4box.onReady = null;
          this.mp4box.onError = null;
        }
      } catch (_) { }
      if (this.fetching) {
        this.fetching.abort();
        this.fetching = null;
      }
      try { if (this._seekHandler) this.p.off('seeking', this._seekHandler); } catch (_) { }
      if (this.blobUrl) revokeLater(this.blobUrl);
      this.blobUrl = null;
      this.sbMap.forEach(cell => { cell.queue.length = 0; });
      this.sbMap.clear();
    }

    /* ---------- ManagedMediaSource：遵循取流信号并补回被回收的未来缓存 ---------- */

    _watchManagedSource(ms) {
      this.managedStreaming = ms.streaming !== false;
      const onStart = () => {
        this.managedStreaming = true;
        this._scheduleManagedRecovery();
      };
      const onEnd = () => { this.managedStreaming = false; };
      const onTime = () => this._scheduleManagedRecovery();
      ms.addEventListener('startstreaming', onStart);
      ms.addEventListener('endstreaming', onEnd);
      this.p.on('timeupdate', onTime);
      this.managedCleanup.push(() => {
        ms.removeEventListener('startstreaming', onStart);
        ms.removeEventListener('endstreaming', onEnd);
        this.p.off('timeupdate', onTime);
      });
    }

    _scheduleManagedRecovery() {
      if (this.dead || !this.managed || !this.playbackReady || !this.managedStreaming ||
          this.managedRecovering || !this.managedEvicted.length || this.managedRecoveryTimer !== null) return;
      this.managedRecoveryTimer = setTimeout(() => {
        this.managedRecoveryTimer = null;
        if (this.dead || !this.managedStreaming || this.v.seeking) return;
        try {
          const current = Math.max(0, Number(this.v.currentTime) || 0);
          let missing = Infinity;
          this.managedEvicted = this.managedEvicted.filter(range => {
            if (range.end <= current + 0.05) return false;
            let from = Math.max(current, range.start);
            const buffered = range.cell.sb.buffered;
            for (let i = 0; i < buffered.length && from < range.end; i++) {
              if (buffered.end(i) <= from) continue;
              if (buffered.start(i) > from + 0.05) break;
              from = Math.max(from, buffered.end(i));
            }
            if (from >= range.end - 0.05) return false;
            if (from < current + AHEAD_SECONDS) missing = Math.min(missing, from);
            return true;
          });
          if (Number.isFinite(missing)) this._recoverManagedBuffer(missing);
        } catch (error) { this._fatal(error); }
      }, 120);
    }

    async _recoverManagedBuffer(target) {
      if (this.dead || this.managedRecovering) return;
      this.managedRecovering = true;
      const sequence = this.seekSequence;
      const generation = ++this.pumpGen;
      try {
        if (this.fetching) {
          this.fetching.abort();
          this.fetching = null;
        }
        // 等旧追加完成再修改 MP4Box 的样本位置，避免旧队列释放新一轮样本。
        const drained = await this._waitForQueueDrain(generation);
        if (this.dead || sequence !== this.seekSequence || generation !== this.pumpGen) return;
        if (!drained) throw new Error('等待托管缓存队列排空超时');
        const offset = mp4boxSeekOffset(this.mp4box, Math.max(0, target - 0.1));
        if (this.total && offset >= this.total) throw new Error('托管缓存补拉位置超出文件范围');
        // 从最早缺口重新顺序取流，也会补齐其后的缺口；后续新回收仍单独记录。
        this.managedEvicted.length = 0;
        this.onStatus('系统回收了缓存，正在补充…');
        this._pumpFrom(offset).catch(error => this._fatal(error));
      } catch (error) {
        if (!this.dead && sequence === this.seekSequence && generation === this.pumpGen) {
          this._fatal(new Error('托管缓存恢复失败：' + (error.message || error)));
        }
      } finally {
        this.managedRecovering = false;
        this._scheduleManagedRecovery();
      }
    }

    /* ---------- 解析 MP4 元数据（fast-start 文件） ---------- */

    async _readRange(start, end, timeout = RANGE_TIMEOUT_MS) {
      if (this.dead) throw new Error('aborted');
      const request = gmRange(this.url, start, end, timeout);
      this.fetching = request;
      try {
        const result = await request.promise;
        if (result.total) this.total = result.total;
        return result;
      } finally {
        if (this.fetching === request) this.fetching = null;
      }
    }

    async _loadMoov() {
      // 快速路径：绝大多数 Iwara 文件是 ftyp + moov 开头，moov 在 1 MB 内。
      // 一次 Range 取回文件头即可完成元数据解析，避免逐盒往返（每盒 2 次请求）
      // 在慢线路上拖长接管时间、放大竞态窗口。快速路径不适用时回落到逐盒扫描。
      try {
        return await this._loadMoovFromHead();
      } catch (error) {
        if (error && error.useBoxWalk) return this._loadMoovByBoxes();
        throw error;
      }
    }

    async _loadMoovFromHead() {
      const headWanted = FIRST_CHUNK_BYTES;
      const head = await this._readRange(0, headWanted - 1, METADATA_TIMEOUT_MS);
      const buf = head.buf;
      const view = new DataView(buf);
      const bytes = new Uint8Array(buf);
      let offset = 0;

      const readyPromise = new Promise((resolve, reject) => {
        this.mp4box.onReady = resolve;
        this.mp4box.onError = error => reject(new Error('MP4Box 解析失败：' + String(error || 'unknown')));
      });
      readyPromise.catch(() => { });

      const inapplicable = () => {
        const error = new Error('文件头结构不适合快速解析，改用逐盒扫描');
        error.useBoxWalk = true;
        return error;
      };

      for (let index = 0; index < MAX_METADATA_BOXES; index++) {
        if (this.dead) throw new Error('aborted');
        if (offset + 8 > buf.byteLength) throw inapplicable();
        const size32 = view.getUint32(offset);
        const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
        let headerSize = 8;
        let boxSize = size32;
        if (size32 === 1) {
          if (offset + 16 > buf.byteLength) throw inapplicable();
          boxSize = readUint64(view, offset + 8);
          headerSize = 16;
        } else if (size32 === 0) {
          throw new Error('遇到长度延伸至文件末尾的 MP4 盒，无法安全进行 Range 流式解析');
        }
        if (!Number.isSafeInteger(boxSize) || boxSize < headerSize) {
          throw new Error('MP4 盒长度无效：' + type);
        }
        if (type === 'mdat') {
          throw new Error('MP4 的 moov 位于 mdat 之后，当前版本将回退完整下载');
        }
        if (boxSize > MAX_METADATA_BOX_BYTES) {
          throw new Error('MP4 元数据盒过大，当前版本将回退完整下载');
        }
        if (this.total && offset + boxSize > this.total) {
          throw new Error('MP4 元数据盒超出文件长度');
        }

        if (type === 'moov') {
          let moovBuf;
          if (offset + boxSize <= buf.byteLength) {
            moovBuf = buf.slice(offset, offset + boxSize);
          } else {
            const tail = await this._readRange(offset, offset + boxSize - 1, METADATA_TIMEOUT_MS);
            if (tail.buf.byteLength !== boxSize) throw new Error('MP4 元数据盒下载不完整：moov');
            moovBuf = tail.buf;
          }
          // 先喂 moov 之前的盒（通常只有 ftyp），再喂 moov 本身，保证 fileStart 对齐。
          if (offset > 0) {
            const before = buf.slice(0, offset);
            before.fileStart = 0;
            try { this.mp4box.appendBuffer(before); }
            catch (error) { throw new Error('MP4Box 读取文件头失败：' + (error && error.message || error)); }
          }
          moovBuf.fileStart = offset;
          try { this.mp4box.appendBuffer(moovBuf); }
          catch (error) { throw new Error('MP4Box 读取 moov 盒失败：' + (error && error.message || error)); }
          let parsedInfo;
          try {
            parsedInfo = await Promise.race([
              readyPromise,
              delay(METADATA_TIMEOUT_MS).then(() => { throw new Error('等待 MP4 moov 解析超时'); }),
            ]);
          } catch (error) {
            throw error;
          }
          this.feedPos = offset + boxSize;
          return parsedInfo;
        }

        offset += boxSize;
        if (offset > buf.byteLength) throw inapplicable();
      }
      throw inapplicable();
    }

    async _loadMoovByBoxes() {
      let offset = 0;
      let parsedInfo = null;
      let parseError = null;
      const readyPromise = new Promise((resolve, reject) => {
        this.mp4box.onReady = resolve;
        this.mp4box.onError = error => reject(new Error('MP4Box 解析失败：' + String(error || 'unknown')));
      });
      // onError 可能早于 moov 盒到达；先挂一个拒绝处理器，稍后仍会 await 原 Promise。
      readyPromise.catch(() => { });

      for (let index = 0; index < MAX_METADATA_BOXES; index++) {
        if (this.dead) throw new Error('aborted');

        const headerResult = await this._readRange(offset, offset + 7, METADATA_TIMEOUT_MS);
        const header = headerResult.buf;
        if (header.byteLength < 8) throw new Error('MP4 文件头不完整');
        const headerView = new DataView(header);
        const size32 = headerView.getUint32(0);
        const headerBytes = new Uint8Array(header);
        const type = String.fromCharCode(headerBytes[4], headerBytes[5], headerBytes[6], headerBytes[7]);
        let headerSize = 8;
        let boxSize = size32;

        if (size32 === 1) {
          const extended = await this._readRange(offset, offset + 15, METADATA_TIMEOUT_MS);
          if (extended.buf.byteLength < 16) throw new Error('MP4 扩展盒头不完整');
          boxSize = readUint64(new DataView(extended.buf), 8);
          headerSize = 16;
        } else if (size32 === 0) {
          throw new Error('遇到长度延伸至文件末尾的 MP4 盒，无法安全进行 Range 流式解析');
        }

        if (!Number.isSafeInteger(boxSize) || boxSize < headerSize) {
          throw new Error('MP4 盒长度无效：' + type);
        }
        if (type === 'mdat') {
          throw new Error('MP4 的 moov 位于 mdat 之后，当前版本将回退完整下载');
        }
        if (boxSize > MAX_METADATA_BOX_BYTES) {
          throw new Error('MP4 元数据盒过大，当前版本将回退完整下载');
        }
        if (this.total && offset + boxSize > this.total) {
          throw new Error('MP4 元数据盒超出文件长度');
        }

        const boxResult = await this._readRange(offset, offset + boxSize - 1, METADATA_TIMEOUT_MS);
        if (boxResult.buf.byteLength !== boxSize) throw new Error('MP4 元数据盒下载不完整：' + type);
        boxResult.buf.fileStart = offset;

        try {
          this.mp4box.appendBuffer(boxResult.buf);
        } catch (error) {
          throw new Error('MP4Box 读取 ' + type + ' 盒失败：' + (error && error.message || error));
        }

        offset += boxSize;
        if (type === 'moov') {
          try {
            parsedInfo = await Promise.race([
              readyPromise,
              delay(METADATA_TIMEOUT_MS).then(() => { throw new Error('等待 MP4 moov 解析超时'); }),
            ]);
          } catch (error) {
            parseError = error;
          }
          if (parseError) throw parseError;
          this.feedPos = offset;
          return parsedInfo;
        }
      }

      throw new Error('在 MP4 前 ' + MAX_METADATA_BOXES + ' 个盒中未找到 moov');
    }

    /* ---------- SourceBuffer 追加与队列 ---------- */

    async _waitSourceBufferIdle(sb, timeoutMs = 15_000) {
      if (!sb.updating) return true;
      return new Promise(resolve => {
        let settled = false;
        const finish = value => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          sb.removeEventListener('updateend', onEnd);
          sb.removeEventListener('error', onEnd);
          sb.removeEventListener('abort', onEnd);
          resolve(value);
        };
        const onEnd = () => finish(!sb.updating);
        const timer = setTimeout(() => finish(!sb.updating), timeoutMs);
        sb.addEventListener('updateend', onEnd);
        sb.addEventListener('error', onEnd);
        sb.addEventListener('abort', onEnd);
      });
    }

    async _append(cell, buffer) {
      if (this.dead) return false;
      const sb = cell.sb;
      cell.lastError = null;
      const idle = await this._waitSourceBufferIdle(sb);
      if (!idle || this.dead) {
        cell.lastError = new Error('SourceBuffer 等待空闲超时');
        return false;
      }

      return new Promise(resolve => {
        let settled = false;
        const finish = (ok, error = null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          sb.removeEventListener('updateend', onUpdateEnd);
          sb.removeEventListener('error', onError);
          sb.removeEventListener('abort', onAbort);
          if (error) cell.lastError = error;
          resolve(ok);
        };
        const onUpdateEnd = () => finish(true);
        const onError = () => finish(false, new Error('SourceBuffer append error'));
        const onAbort = () => finish(false, new Error('SourceBuffer append aborted'));
        const timer = setTimeout(() => finish(false, new Error('SourceBuffer append 超时')), 15_000);
        sb.addEventListener('updateend', onUpdateEnd);
        sb.addEventListener('error', onError);
        sb.addEventListener('abort', onAbort);
        try { sb.appendBuffer(buffer); }
        catch (error) { finish(false, error); }
      });
    }

    async _drain(cell) {
      if (cell.busy || this.dead) return;
      cell.busy = true;
      while (cell.queue.length && !this.dead) {
        const item = cell.queue.shift();
        let ok = await this._append(cell, item.buffer);
        if (!ok && !this.dead && cell.lastError && cell.lastError.name === 'QuotaExceededError' && !item.quotaRetried) {
          // MSE 缓冲配额不足：强制清理已播区间后重试一次，避免直接整段回退。
          item.quotaRetried = true;
          this._trimBuffer(cell, true);
          await delay(150);
          ok = await this._append(cell, item.buffer);
        }
        if (!ok) {
          if (!this.dead) {
            const detail = cell.lastError ? '：' + (cell.lastError.name || cell.lastError.message || '') : '';
            this._fatal(new Error('MSE 分片追加失败（' + cell.kind + detail + '）'));
          }
          cell.queue.length = 0;
          break;
        }
        if (!item.init) {
          cell.count++;
          if (Number.isFinite(item.sampleNumber) && this.mp4box && typeof this.mp4box.releaseUsedSamples === 'function') {
            try { this.mp4box.releaseUsedSamples(cell.trackId, item.sampleNumber); } catch (_) { }
          }
        }
      }
      cell.busy = false;
      this._trimBuffer(cell);
    }

    _trimBuffer(cell, force = false) {
      try {
        const sb = cell.sb;
        if (sb.updating && !force) return;
        if (sb.updating) return;
        const buffered = sb.buffered;
        if (!buffered.length) return;
        const currentTime = this.v.currentTime;
        const cutoff = currentTime - (force ? 10 : BEHIND_SECONDS);
        const firstStart = buffered.start(0);
        const firstEnd = buffered.end(0);
        if (firstStart < cutoff && cutoff > firstStart) {
          sb.remove(firstStart, Math.min(cutoff, firstEnd));
        }
      } catch (_) { }
    }

    async _waitForFirstSegments(targetTime) {
      const start = Date.now();
      while (!this.dead && Date.now() - start < FIRST_SEGMENT_TIMEOUT_MS) {
        const videoCell = this.trackInfo && this.sbMap.get(this.trackInfo.video.id);
        if (videoCell && videoCell.count > 0) {
          const buffered = this.v.buffered;
          for (let i = 0; i < buffered.length; i++) {
            const from = buffered.start(i);
            const to = buffered.end(i);
            if (targetTime <= 0.5 && from <= 0.5 && to > 0.2) return;
            if (targetTime > 0.5 && targetTime >= from - 0.5 && targetTime <= to + 0.5) return;
          }
        }
        await delay(120);
      }
      if (this.dead) throw new Error('aborted');
      throw new Error('等待首个可播放分片超时');
    }

    async _waitForQueueDrain(gen) {
      const start = Date.now();
      while (!this.dead && gen === this.pumpGen && Date.now() - start < 30_000) {
        let pending = false;
        this.sbMap.forEach(cell => {
          if (cell.queue.length || cell.busy || cell.sb.updating) pending = true;
        });
        if (!pending) return true;
        await delay(100);
      }
      return false;
    }

    _isCurrentBlob() {
      try {
        if (!this.blobUrl || !this.v) return false;
        // 移动端 currentSrc 可能在 load 后短暂保留旧官方地址；用已设置的 src 辅助判断。
        return this.v.currentSrc === this.blobUrl || this.v.src === this.blobUrl;
      } catch (_) { return false; }
    }

    _fatal(error) {
      if (this.dead || this._fatalSent) return;
      // 若播放器已经被外部（站点自身/清晰度菜单）切到别的地址，我们的
      // SourceBuffer 被移除后追加必然抛 InvalidStateError；这不是流式失败，
      // 静默停机即可，不要再触发整段下载去覆盖用户正在看的画面。
      if (this.blobUrl && this.v && this.v.currentSrc && !this._isCurrentBlob()) {
        log('播放器已被外部切换，静默停止代理，不再回退下载');
        this.onStatus('', { hide: true });
        this.stop();
        return;
      }
      this._fatalSent = true;
      this.onFatal(error instanceof Error ? error : new Error(String(error)));
    }

    /* ---------- Range 顺序拉流 ---------- */

    async _pumpFrom(startPosition) {
      const generation = ++this.pumpGen;
      let position = Math.max(0, Math.floor(startPosition));
      let first = true;
      let retries = 0;

      while (!this.dead && generation === this.pumpGen) {
        if (await this._waitBackpressure(generation)) return;
        if (this.dead || generation !== this.pumpGen) return;

        if (this.total && position >= this.total) {
          await this._finishStream(generation);
          return;
        }

        const wanted = first ? SEEK_CHUNK_BYTES : CHUNK_BYTES;
        first = false;
        const end = this.total ? Math.min(position + wanted - 1, this.total - 1) : position + wanted - 1;
        const wantedBytes = end - position + 1;
        const request = gmRange(this.url, position, end);
        this.fetching = request;

        let result;
        try {
          result = await request.promise;
        } catch (error) {
          if (this.fetching === request) this.fetching = null;
          if (this.dead || generation !== this.pumpGen || error.aborted || error.message === 'aborted') return;
          if (error.status === 416) {
            const match = /content-range\s*:\s*bytes\s+\*\/(\d+)/i.exec(error.responseHeaders || '');
            if (match) this.total = Number(match[1]);
            if (this.total && position >= this.total) {
              await this._finishStream(generation);
            } else {
              this._fatal(new Error('上游拒绝当前 Range 请求（416），但请求位置尚未到达文件末尾'));
            }
            return;
          }
          retries++;
          if (retries > 3) {
            this._fatal(new Error('Range 拉流连续失败：' + (error.message || error)));
            return;
          }
          this.onStatus('网络波动，重试 ' + retries + '/3…');
          await delay(700 * retries);
          continue;
        }
        if (this.fetching === request) this.fetching = null;
        if (this.dead || generation !== this.pumpGen) return;
        retries = 0;

        if (result.total) this.total = result.total;
        if (!result.buf.byteLength) {
          this._fatal(new Error('Range 返回空数据'));
          return;
        }

        const buffer = result.buf;
        buffer.fileStart = position;
        position += buffer.byteLength;
        this.feedPos = position;

        try {
          this.mp4box.appendBuffer(buffer);
        } catch (error) {
          this._fatal(new Error('MP4 分片处理失败：' + (error && error.message || error)));
          return;
        }

        const reachedEnd = (this.total && position >= this.total) || buffer.byteLength < wantedBytes;
        if (reachedEnd) {
          await this._finishStream(generation);
          return;
        }
      }
    }

    async _finishStream(generation) {
      if (this.dead || generation !== this.pumpGen) return;
      try { this.mp4box.flush(); } catch (error) {
        this._fatal(new Error('MP4 结束分片处理失败：' + (error && error.message || error)));
        return;
      }
      const drained = await this._waitForQueueDrain(generation);
      if (!drained) {
        if (!this.dead && generation === this.pumpGen) this._fatal(new Error('等待 MSE 分片队列排空超时'));
        return;
      }
      if (this.dead || generation !== this.pumpGen) return;
      try {
        if (this.ms && this.ms.readyState === 'open') this.ms.endOfStream();
      } catch (_) { }
      this.onStatus('缓冲完成');
      layer.show('◈ 缓冲完成');
    }

    async _waitBackpressure(generation) {
      while (!this.dead && generation === this.pumpGen) {
        // 已经在途的块允许完成；后续请求等浏览器再次允许取流。
        if (this.managed && !this.managedStreaming) {
          await delay(200);
          continue;
        }
        const currentTime = this.v.currentTime;
        const buffered = this.v.buffered;
        let ahead = 0;
        for (let i = 0; i < buffered.length; i++) {
          if (buffered.start(i) <= currentTime + 0.5 && buffered.end(i) > currentTime) {
            ahead = buffered.end(i) - currentTime;
            break;
          }
        }
        let queueFull = false;
        this.sbMap.forEach(cell => {
          if (cell.queue.length > MAX_QUEUE) queueFull = true;
        });
        if (ahead < AHEAD_SECONDS && !queueFull) return false;
        await delay(800);
      }
      return true;
    }

    /* ---------- Seek ---------- */

    _onSeeking() {
      clearTimeout(this.seekDebounce);
      const sequence = ++this.seekSequence;
      this.seekDebounce = setTimeout(() => {
        if (this.dead || sequence !== this.seekSequence) return;
        const target = this.v.currentTime;
        const buffered = this.v.buffered;
        for (let i = 0; i < buffered.length; i++) {
          if (target >= buffered.start(i) + 0.3 && target <= buffered.end(i) - 0.3) {
            // 用户跳到了已有缓冲区，清除上一次可能遗留的“跳转中”提示。
            this.onStatus('', { hide: true });
            return;
          }
        }
        this._seekTo(target, sequence);
      }, 260);
    }

    async _waitForSeekBuffer(target, generation, sequence) {
      const start = Date.now();
      while (!this.dead && sequence === this.seekSequence && generation === this.pumpGen &&
             Date.now() - start < SEEK_BUFFER_TIMEOUT_MS) {
        try {
          const buffered = this.v.buffered;
          let containsTarget = false;
          for (let i = 0; i < buffered.length; i++) {
            if (target >= buffered.start(i) - 0.25 && target <= buffered.end(i) + 0.05) {
              containsTarget = true;
              break;
            }
          }
          if (containsTarget && !this.v.seeking) return true;
        } catch (_) { }
        await delay(120);
      }
      if (this.dead || sequence !== this.seekSequence || generation !== this.pumpGen) return false;
      throw new Error('等待目标位置的媒体分片超时');
    }

    async _seekTo(target, sequence) {
      try {
        if (!this.mp4box || typeof this.mp4box.seek !== 'function') {
          throw new Error('MP4Box 不支持时间定位');
        }
        if (this.dead || sequence !== this.seekSequence) return;

        // 先计算偏移；若计算失败，不要提前中断当前正常拉流。
        const offset = mp4boxSeekOffset(this.mp4box, target);
        if (this.total && offset >= this.total) throw new Error('目标位置超出媒体文件范围');
        if (this.dead || sequence !== this.seekSequence) return;

        this.onStatus('跳转中… ' + this._formatTime(target), { sticky: true });
        this.pumpGen++;
        if (this.fetching) {
          this.fetching.abort();
          this.fetching = null;
        }

        // _pumpFrom 会同步递增 pumpGen；捕获该代号用于判断是否被后续 Seek/换源取消。
        this._pumpFrom(offset).catch(error => this._fatal(error));
        const generation = this.pumpGen;
        const ready = await this._waitForSeekBuffer(target, generation, sequence);
        if (!ready || this.dead || sequence !== this.seekSequence) return;

        // 成功提示替换“跳转中”，短暂显示后自动淡出，不再永久遮挡画面。
        this.onStatus('已跳转至 ' + this._formatTime(target), { duration: 1800 });
      } catch (error) {
        if (this.dead || sequence !== this.seekSequence || error.aborted || error.message === 'aborted') return;
        this.onStatus('跳转失败：' + (error && error.message || error), { duration: 4500 });
        log('seek error', error);
      }
    }

    _formatTime(seconds) {
      const value = Math.max(0, Math.floor(seconds || 0));
      return Math.floor(value / 60) + ':' + String(value % 60).padStart(2, '0');
    }
  }

  /* ============================== 整段下载回退 ============================== */

  function fullDownloadAndPlay(player, proxyHost, officialUrl, startTime, autoPlay, isCurrent, onProgress) {
    const request = gmRequest({
      method: 'GET',
      url: buildProxyUrl(proxyHost, officialUrl),
      responseType: 'arraybuffer',
      timeout: 15 * 60 * 1000,
      onprogress(response) {
        if (!isCurrent()) return;
        const total = response.total || 0;
        onProgress(total
          ? '⇩ 整段下载 ' + Math.floor(response.loaded / total * 100) + '%'
          : '⇩ 已下载 ' + (response.loaded / 1024 / 1024).toFixed(0) + ' MB');
      },
    });
    const promise = request.promise.then(response => {
      if (!isCurrent()) throw abortError();
      if (response.status !== 200) throw new Error('HTTP ' + response.status + '（整段下载预期 HTTP 200）');
      // 整段文件无需交给 MP4Box，直接构造 Blob，避免额外复制大文件占用手机内存。
      const buf = response.response;
      if ((!ArrayBuffer.isView(buf) && Object.prototype.toString.call(buf) !== '[object ArrayBuffer]') || !buf.byteLength) {
        throw new Error('下载响应为空或不是二进制数据');
      }
      let objectUrl = '';
      try {
        objectUrl = URL.createObjectURL(new Blob([buf], { type: 'video/mp4' }));
        prepareMediaElement(player);
        player.one('loadedmetadata', () => {
          if (!isCurrent()) return;
          try { player.currentTime(Math.max(0, startTime || 0)); } catch (_) { }
          if (autoPlay) tryPlay(player, () => {
            if (isCurrent()) onProgress('✓ 下载完成 · 请点播放器 ▶ 播放');
          });
        });
        player.src({ src: objectUrl, type: 'video/mp4' });
        if (typeof player.load === 'function') player.load();
        return objectUrl;
      } catch (error) {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        throw error;
      }
    });
    return { promise, abort: request.abort };
  }

  /* ============================== 原生反代回退 ============================== */

  // MSE 不可用或脚本管理器的 Range 请求不兼容时，由浏览器直接加载同一反代 URL。
  // 仍使用选中的线路，浏览器自行处理 Range/解码，避免立即把整个视频下载进手机内存。
  class NativeProxy {
    constructor(player, proxyHost, officialUrl, hooks = {}) {
      this.p = player;
      this.proxyHost = proxyHost;
      this.officialUrl = officialUrl;
      this.url = buildProxyUrl(proxyHost, officialUrl);
      this.onStatus = hooks.onStatus || (() => { });
      this.onFatal = hooks.onFatal || (() => { });
      this.corsForRendering = !!hooks.corsForRendering;
      this.corsVideo = null;
      this.dead = false;
      this.playbackReady = false;
      this.cleanup = null;
      this.cancel = null;
    }

    async start(startTime, autoPlay) {
      const video = prepareMediaElement(this.p);
      if (!this.corsForRendering || !video || video.hasAttribute('crossorigin')) {
        return this.startAttempt(video, startTime, autoPlay);
      }
      // 浏览器必须以 CORS 模式加载视频，服务器许可后 WebGL 才能读取帧。
      this.corsVideo = video;
      video.crossOrigin = 'anonymous';
      try {
        await this.startAttempt(video, startTime, autoPlay);
      } catch (error) {
        if (this.dead || error?.aborted) throw error;
        this.cleanup?.();
        this.restoreCrossOrigin();
        this.playbackReady = false;
        log('原生反代 CORS 模式未能起播，尝试普通播放', error);
        return this.startAttempt(video, startTime, autoPlay);
      }
    }

    restoreCrossOrigin() {
      if (this.corsVideo?.crossOrigin === 'anonymous') this.corsVideo.removeAttribute('crossorigin');
      this.corsVideo = null;
    }

    startAttempt(video, startTime, autoPlay) {
      return new Promise((resolve, reject) => {
        let metadataReady = false;
        let settled = false;
        let failed = false;
        let timer = null;
        let stallTimer = null;
        let lastTime = 0;
        const clearStall = () => { clearTimeout(stallTimer); stallTimer = null; };
        const finish = error => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) reject(error); else resolve();
        };
        const fail = error => {
          if (this.dead || failed) return;
          failed = true;
          clearStall();
          if (!settled) finish(error); else this.onFatal(error);
        };
        const armStartup = (timeout, message) => {
          clearTimeout(timer);
          timer = setTimeout(() => fail(new Error(message)), timeout);
        };
        const onBlocked = () => {
          if (!this.dead && !failed) this.onStatus('请点播放器 ▶ 继续原生加载', { sticky: true });
        };
        const onCanPlay = () => {
          if (this.dead || failed || !metadataReady || (video && video.seeking)) return;
          const readyState = video ? video.readyState : (this.p.readyState && this.p.readyState());
          if (!(readyState >= 3)) return;
          this.playbackReady = true;
          clearStall();
          if (!settled) {
            finish();
            this.onStatus(this.p.paused() ? '原生反代已连接 · 请点 ▶ 播放' : '原生反代已就绪 · ' + this.proxyHost);
          }
        };
        const onMetadata = () => {
          if (this.dead || metadataReady || failed) return;
          metadataReady = true;
          // 元数据不代表目标位置有可播放数据；恢复进度后继续守护首帧缓冲。
          armStartup(FIRST_SEGMENT_TIMEOUT_MS, '原生反代等待可播放数据超时');
          try { this.p.currentTime(Math.max(0, Number(startTime) || 0)); } catch (_) { }
          this.onStatus('原生反代缓冲目标位置…', { sticky: true });
          if (autoPlay) tryPlay(this.p, onBlocked);
          onCanPlay();
        };
        const onPlaying = () => {
          if (this.dead || failed || !metadataReady) return;
          this.playbackReady = true;
          finish();
          clearStall();
          lastTime = Number(this.p.currentTime()) || 0;
          this.onStatus('原生反代播放 · ' + this.proxyHost);
        };
        const onWaiting = () => {
          if (this.dead || failed || !settled || this.p.paused() || stallTimer !== null ||
              (typeof this.p.ended === 'function' && this.p.ended())) return;
          stallTimer = setTimeout(() => fail(new Error('原生反代播放缓冲停滞超时')), NATIVE_STALL_TIMEOUT_MS);
        };
        const onPlay = () => {
          const readyState = video ? video.readyState : (this.p.readyState && this.p.readyState());
          if (!(readyState >= 3) || (video && video.seeking)) onWaiting();
        };
        const onTime = () => {
          const current = Number(this.p.currentTime());
          const readyState = video ? video.readyState : (this.p.readyState && this.p.readyState());
          if (Number.isFinite(current) && current > lastTime + 0.05 && readyState >= 3 &&
              !(video && video.seeking)) clearStall();
          if (Number.isFinite(current)) lastTime = current;
        };
        const onError = () => {
          if (this.dead) return;
          const detail = this.p.error && this.p.error();
          const error = new Error('原生反代播放失败' + (detail && detail.code ? '（媒体错误 ' + detail.code + '）' : ''));
          fail(error);
        };
        const listeners = {
          loadedmetadata: onMetadata, canplay: onCanPlay, seeked: onCanPlay, playing: onPlaying,
          waiting: onWaiting, stalled: onWaiting, seeking: onWaiting, play: onPlay,
          timeupdate: onTime, pause: clearStall, ended: clearStall, error: onError,
        };
        this.cleanup = () => {
          clearTimeout(timer);
          clearStall();
          Object.entries(listeners).forEach(([name, listener]) => this.p.off(name, listener));
        };
        this.cancel = () => finish(abortError());
        Object.entries(listeners).forEach(([name, listener]) => this.p.on(name, listener));
        armStartup(METADATA_TIMEOUT_MS, '原生反代连接超时');
        try {
          this.onStatus('尝试原生反代连接…', { sticky: true });
          this.p.src({ src: this.url, type: 'video/mp4' });
          if (typeof this.p.load === 'function') this.p.load();
          if (autoPlay) tryPlay(this.p, onBlocked);
        } catch (error) { fail(error); }
      });
    }

    stop() {
      if (this.dead) return;
      this.dead = true;
      if (this.cancel) this.cancel();
      if (this.cleanup) this.cleanup();
      this.restoreCrossOrigin();
      this.cancel = null;
      this.cleanup = null;
    }
  }

  /* ============================== 控制器 ============================== */

  const ctrl = {
    player: null,
    playerEl: null,
    mode: 'official',
    active: null,
    lastOfficialUrl: '',
    operationId: 0,
    fallbackRequest: null,
    fallbackBlobUrl: null,
    lastRoute: location.pathname,
    lastKnownTime: 0,
    lastHandledOfficialUrl: '',
    watchTimer: null,
    pendingUrl: '',
    pendingSince: 0,
    sourceWatchGraceUntil: 0,
    preserveLastKnownTime: false,

    boot(player) {
      this.player = player;
      this.playerEl = player.el();
      this.mode = getSavedKey();
      this.lastRoute = location.pathname;
      this.lastKnownTime = 0;
      this.lastOfficialUrl = '';
      this.lastHandledOfficialUrl = '';
      this.pendingUrl = '';
      this.pendingSince = 0;
      this.sourceWatchGraceUntil = 0;
      this.preserveLastKnownTime = false;
      layer.ensure(this.playerEl);

      // 实测当前 Iwara 的 Video.js 构建在切换官方清晰度时不会向播放器派发
      // sourceset 事件，仅靠 sourceset 监听会漏掉切源：旧代理会继续向已被
      // 移除的 SourceBuffer 追加并误报流式失败、回退整段下载。因此增加
      // currentSrc 轮询监视作为主感知通道（sourceset 保留作兼容）。
      if (this.watchTimer) clearInterval(this.watchTimer);
      this.watchTimer = setInterval(() => {
        try { this._watchExternalSource(); }
        catch (error) { log('源监视失败', error); }
      }, 700);

      player.on('sourceset', event => {
        if (this.player !== player) return;
        this._onSourceset(event);
      });
      const rememberTime = () => {
        if (this.player !== player) return;
        // currentSrc 已变、轮询尚未接管的短暂窗口内，也不要把旧进度覆盖成 0。
        if (this.mode !== 'official' && this.lastHandledOfficialUrl) {
          const current = normalizeOfficial(player.currentSrc());
          if (isOfficialMediaUrl(current) && current !== this.lastHandledOfficialUrl) return;
        }
        const time = Number(player.currentTime());
        if (!Number.isFinite(time) || time < 0) return;
        // 外部清晰度切换可能先把 currentTime 短暂归零；等新源恢复到有效进度后再更新快照。
        if (this.preserveLastKnownTime && time <= 0.5) return;
        this.lastKnownTime = time;
        if (time > 0.5) this.preserveLastKnownTime = false;
      };
      player.on('timeupdate', rememberTime);
      player.on('seeking', rememberTime);

      // 脚本晚于播放器初始化时，接管已经存在的官方源。
      setTimeout(() => {
        if (this.player !== player) return;
        const current = normalizeOfficial(player.currentSrc());
        if (isOfficialMediaUrl(current)) this._onSourceset({ src: current });
      }, 800);
    },

    beginOperation() {
      this.operationId++;
      if (this.fallbackRequest) {
        this.fallbackRequest.abort();
        this.fallbackRequest = null;
      }
      this.stopProxy();
      if (this.fallbackBlobUrl) {
        revokeLater(this.fallbackBlobUrl);
        this.fallbackBlobUrl = null;
      }
      return this.operationId;
    },

    detachPlayer() {
      if (this.watchTimer) {
        clearInterval(this.watchTimer);
        this.watchTimer = null;
      }
      this.beginOperation();
      quality4k.destroy();
      this.player = null;
      this.playerEl = null;
      ui.destroy();
      layer.destroy();
    },

    stopProxy() {
      if (this.active) {
        this.active.stop();
        this.active = null;
      }
    },

    _onSourceset(event) {
      if (!this.player) return;
      const raw = event && (event.src || (event.source && event.source.src));
      const sourceUrl = normalizeOfficial(raw || this.player.currentSrc());
      if (!sourceUrl || sourceUrl.startsWith('blob:')) return;

      if (!isOfficialMediaUrl(sourceUrl)) {
        if (!this.lastOfficialUrl) this.lastOfficialUrl = sourceUrl;
        return;
      }

      const previousHandledUrl = this.lastHandledOfficialUrl;
      const routeChanged = location.pathname !== this.lastRoute;
      this.lastOfficialUrl = sourceUrl;
      this.lastHandledOfficialUrl = sourceUrl;
      // sourceset 事件有时先于 currentSrc 更新；短暂忽略轮询读到的旧地址，避免反向误接管。
      this.sourceWatchGraceUntil = Date.now() + 1800;
      this.pendingUrl = '';
      this.lastRoute = location.pathname;
      if (routeChanged) {
        this.lastKnownTime = 0;
        this.preserveLastKnownTime = false;
      } else if (previousHandledUrl && previousHandledUrl !== sourceUrl && this.mode !== 'official') {
        this.preserveLastKnownTime = true;
      }
      if (this.mode === 'official') return;
      if (this.active && !this.active.dead && this.active.officialUrl === sourceUrl) return;

      const liveTime = Number(this.player.currentTime()) || 0;
      const startTime = routeChanged ? 0 : (liveTime > 0.5 ? liveTime : this.lastKnownTime);
      const operation = this.beginOperation();
      this._startProxy(sourceUrl, startTime, operation);
    },

    _watchExternalSource() {
      if (!this.player || this.mode === 'official' || Date.now() < this.sourceWatchGraceUntil) return;
      let current = '';
      try { current = normalizeOfficial(this.player.currentSrc()); } catch (_) { return; }
      if (!current || current.startsWith('blob:') || !isOfficialMediaUrl(current)) {
        this.pendingUrl = '';
        return;
      }
      if (current === this.lastHandledOfficialUrl) {
        this.pendingUrl = '';
        return;
      }
      if (this.active && !this.active.dead && this.active.officialUrl === current) {
        this.lastHandledOfficialUrl = current;
        this.pendingUrl = '';
        return;
      }
      // 去抖 600ms：等站点播放器完成清晰度切换的进度恢复后再接管，
      // 接管进度由 lastKnownTime/liveTime 决定，不会从头播放。
      if (this.pendingUrl !== current) {
        this.pendingUrl = current;
        this.pendingSince = Date.now();
        return;
      }
      if (Date.now() - this.pendingSince < 600) return;
      this.pendingUrl = '';
      log('监视到外部源变化，重新接管', current);
      this._onSourceset({ src: current });
    },

    _startProxy(officialUrl, startTime, operation) {
      const source = getSourceByKey(this.mode);
      if (!source.host || operation !== this.operationId) return;
      const player = this.player;
      const autoPlay = !player.paused() || !!player.autoplay();
      const isCurrent = () => operation === this.operationId && this.player === player;
      this.lastHandledOfficialUrl = officialUrl;

      const showStatus = (message, options = {}) => {
        if (!isCurrent()) return;
        if (options.hide || !message) { layer.hide(); return; }
        layer.show('◈ ' + message, !!options.sticky, options.duration || 2800);
      };
      const externalOfficial = () => {
        let current = '';
        try { current = normalizeOfficial(player.currentSrc()); } catch (_) { }
        // 初始连接失败时 currentSrc 可能仍为本次官方地址，不能因此跳过兼容回退。
        return isOfficialMediaUrl(current) && current !== officialUrl;
      };
      let fallbackTime = Math.max(0, Number(startTime) || 0);
      const resumeTime = () => {
        const live = Number(player.currentTime());
        // 每次换源都会短暂归零，下一阶段失败时仍沿用上次有效进度。
        // 已就绪的源允许用户主动回到开头，不能只取历史最大进度。
        if (Number.isFinite(live) && live >= 0 &&
            (live > 0.5 || (this.active && this.active.playbackReady))) fallbackTime = live;
        this.lastKnownTime = fallbackTime;
        return fallbackTime;
      };

      let nativeStarted = false;
      let downloadStarted = false;
      let native = null;
      const proxy = new MseProxy(player, source.host, officialUrl, {
        onStatus: (message, options) => {
          if (this.active === proxy) showStatus(message, options);
        },
        onFatal: error => startNative(error),
      });
      this.active = proxy;
      showStatus('连接 ' + source.host + ' …', { sticky: true });

      const startDownload = error => {
        if (downloadStarted || !isCurrent() || this.active !== native) return;
        downloadStarted = true;
        const position = resumeTime();
        native.stop();
        this.active = null;
        if (externalOfficial()) return;
        log('原生反代失败，准备完整下载：', error && error.message || error);

        if (proxy.total && proxy.total > MAX_FALLBACK_BYTES) {
          const allow = window.confirm(
            '当前视频约 ' + (proxy.total / 1024 / 1024).toFixed(0) + ' MB，流式播放失败。\n' +
            '完整下载会占用较多内存，是否仍要继续？'
          );
          if (!allow || !isCurrent()) {
            if (isCurrent()) {
              this.switchSource('official');
              layer.show('⚠ 已取消完整下载，已恢复官方线路');
            }
            return;
          }
        }

        showStatus('兼容播放失败，回退完整下载…', { sticky: true });
        const task = fullDownloadAndPlay(
          player, source.host, officialUrl, position, autoPlay, isCurrent,
          message => { if (isCurrent()) layer.show(message, true); }
        );
        this.fallbackRequest = task;
        task.promise.then(objectUrl => {
          if (isCurrent()) {
            this.fallbackBlobUrl = objectUrl;
            this.fallbackRequest = null;
            layer.show('✓ 完整下载完成 · 请点 ▶ 播放');
          } else { revokeLater(objectUrl); }
        }).catch(fallbackError => {
          if (!isCurrent() || fallbackError.aborted || fallbackError.message === 'aborted') return;
          this.fallbackRequest = null;
          this.switchSource('official');
          layer.show('✕ 反代失败，已恢复官方线路：' + (fallbackError.message || fallbackError), false, 6000);
          log('完整下载回退失败', fallbackError);
        });
      };

      const startNative = error => {
        if (nativeStarted || !isCurrent() || this.active !== proxy) return;
        nativeStarted = true;
        const position = resumeTime();
        proxy.stop();
        this.active = null;
        if (externalOfficial()) return;
        log('MSE 失败，尝试原生反代：', error && error.message || error);
        native = new NativeProxy(player, source.host, officialUrl, {
          corsForRendering: quality4k.enabled,
          onStatus: (message, options) => {
            if (this.active === native) showStatus(message, options);
          },
          onFatal: error => startDownload(error),
        });
        this.active = native;
        native.start(position, autoPlay).catch(error => {
          if (!native.dead && isCurrent()) startDownload(error);
        });
      };

      proxy.start(startTime).catch(error => {
        if (proxy.dead || !isCurrent()) return;
        startNative(error);
      });
    },

    switchSource(key) {
      if (!this.player) return;
      const selected = getSourceByKey(key);
      const operation = this.beginOperation();
      this.mode = selected.key;
      saveKey(selected.key);
      ui.refresh();

      if (!selected.host) {
        layer.show('◈ 已切换：官方线路');
        const officialUrl = this.lastOfficialUrl;
        if (officialUrl && isOfficialMediaUrl(officialUrl)) {
          const player = this.player;
          const liveTime = Number(player.currentTime()) || 0;
          const currentTime = liveTime > 0.5 ? liveTime : this.lastKnownTime;
          this.lastKnownTime = currentTime;
          const wasPlaying = !player.paused();
          player.one('loadedmetadata', () => {
            if (operation !== this.operationId || this.player !== player) return;
            try { player.currentTime(currentTime); } catch (_) { }
            if (wasPlaying) tryPlay(player, () => layer.show('◈ 请点播放器 ▶ 播放'));
          });
          player.src({ src: officialUrl, type: 'video/mp4' });
        }
        return;
      }

      let officialUrl = this.lastOfficialUrl;
      const current = normalizeOfficial(this.player.currentSrc());
      if (isOfficialMediaUrl(current)) officialUrl = current;
      if (!officialUrl || !isOfficialMediaUrl(officialUrl)) {
        layer.show('✕ 当前页面没有可代理的官方视频源');
        return;
      }

      const liveTime = Number(this.player.currentTime()) || 0;
      const currentTime = liveTime > 0.5 ? liveTime : this.lastKnownTime;
      this.lastKnownTime = currentTime;
      this.lastOfficialUrl = officialUrl;
      this._startProxy(officialUrl, currentTime, operation);
    },
  };

  /* ============================== 控制栏 UI ============================== */

  function createControlMenu(className, title, buttonLabel, choices, onSelect) {
    const el = document.createElement('div');
    el.className = 'vjs-menu-button-popup vjs-control vjs-button iwsrc-control-menu ' + className;
    el.title = title;
    el.innerHTML = [
      '<button class="vjs-menu-button vjs-menu-button-popup vjs-button" type="button" aria-haspopup="menu" aria-expanded="false">',
      '  <span class="vjs-icon-placeholder iwsrc-btn-label" aria-hidden="true"></span>',
      '</button>',
      '<div class="vjs-menu" role="presentation" style="display:none;">',
      '  <ul class="vjs-menu-content" role="menu"></ul>',
      '</div>',
    ].join('');
    const button = el.querySelector('button');
    const label = el.querySelector('.iwsrc-btn-label');
    const menu = el.querySelector('.vjs-menu');
    const list = menu.querySelector('.vjs-menu-content');
    const items = [];
    let hovering = false;
    let open = false;
    button.setAttribute('aria-label', title);
    label.textContent = buttonLabel;
    const setOpen = value => {
      open = value;
      el.classList.toggle('iwsrc-open', open);
      menu.style.display = open ? 'block' : 'none';
      button.setAttribute('aria-expanded', String(open));
    };
    for (const choice of choices) {
      const item = document.createElement('li');
      item.className = 'vjs-menu-item';
      item.setAttribute('role', 'menuitemradio');
      item.setAttribute('aria-checked', 'false');
      item.tabIndex = 0;
      item.textContent = choice.label;
      const activate = event => {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        if (event.type === 'keydown') button.focus({ preventScroll: true });
        onSelect(choice);
      };
      item.addEventListener('click', activate);
      item.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') activate(event);
      });
      list.appendChild(item);
      items.push(item);
    }
    // 鼠标和悬浮触控笔通过悬停展开，触屏和键盘使用按钮点击。
    el.addEventListener('pointerenter', event => {
      if (event.pointerType !== 'mouse' && event.pointerType !== 'pen') return;
      hovering = true;
      setOpen(true);
    });
    el.addEventListener('pointerleave', event => {
      if (event.pointerType !== 'mouse' && event.pointerType !== 'pen') return;
      hovering = false;
      setOpen(false);
    });
    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      setOpen(hovering && event.detail > 0 ? true : !open);
    });
    return {
      el, button, label, items,
      close(restoreFocus = false) {
        if (restoreFocus && open && el.contains(document.activeElement)) button.focus({ preventScroll: true });
        setOpen(false);
      },
      select(key) {
        items.forEach((item, index) => {
          const selected = choices[index].key === key;
          item.classList.toggle('active', selected);
          item.classList.toggle('vjs-selected', selected);
          item.setAttribute('aria-checked', String(selected));
        });
      },
    };
  }

  const ui = {
    menu: null,
    get btn() { return this.menu?.el || null; },

    inject() {
      const bar = ctrl.playerEl && ctrl.playerEl.querySelector('.vjs-control-bar');
      if (!bar) return false;
      const anchor = bar.querySelector('.vjs-resolution-button') || bar.querySelector('.vjs-settings-button');
      if (this.btn?.isConnected && this.btn.parentElement === bar) {
        quality4k.placeAfter(this.btn, anchor);
        return true;
      }
      this.destroy();
      if (!anchor?.parentNode) return false;

      const style = document.createElement('style');
      style.className = 'iwsrc-source-style';
      style.textContent = [
        '.video-js .iwsrc-control-menu{position:relative;}',
        '.video-js .iwsrc-control-menu>button{display:flex;align-items:center;justify-content:center;}',
        '.video-js .iwsrc-control-menu .iwsrc-btn-label{display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;letter-spacing:0;white-space:nowrap;text-align:center;}',
        '.video-js .iwsrc-control-menu .iwsrc-btn-label:before{content:none!important;}',
        '.video-js .iwsrc-control-menu .vjs-menu{display:none;left:50%!important;right:auto!important;transform:translateX(-50%)!important;width:136px!important;min-width:136px!important;max-width:136px!important;box-sizing:border-box;}',
        '.video-js .iwsrc-control-menu.iwsrc-open .vjs-menu{display:block;}',
        '.video-js .iwsrc-control-menu .vjs-menu-content{width:100%;max-height:60vh;overflow-y:auto;box-sizing:border-box;text-align:center;}',
        '.video-js .iwsrc-control-menu .vjs-menu-item{display:flex;align-items:center;justify-content:center;width:100%;min-height:2.4em;box-sizing:border-box;padding:0 8px!important;white-space:nowrap;text-align:center!important;}',
        '.video-js .iwsrc-control-menu .vjs-menu-item.vjs-selected{font-weight:700;}',
        '.video-js .iwsrc-4k-button{display:flex;align-items:center;justify-content:center;}',
        '.video-js .iwsrc-4k-button .iwsrc-btn-label{padding:2px 4px;border:1px solid currentColor;border-radius:4px;font:700 11px/1.15 system-ui,sans-serif;}',
        '.video-js .iwsrc-4k-button[data-state=pending] .iwsrc-btn-label{color:#fbd38d;border-style:dashed;}',
        '.video-js .iwsrc-4k-button[data-state=active] .iwsrc-btn-label{color:#afffd9;background:#164e3a;}',
        '.video-js .iwsrc-4k-button[data-state=unavailable] .iwsrc-btn-label{color:#fbd38d;}',
      ].join('');
      if (!document.querySelector('style.iwsrc-source-style')) {
        (document.head || document.documentElement).appendChild(style);
      }

      this.menu = createControlMenu('iwsrc-source-button', '播放源', '源', SOURCES, source => ctrl.switchSource(source.key));
      this.menu.items.forEach((item, index) => { item.dataset.sourceKey = SOURCES[index].key; });
      quality4k.placeAfter(this.btn, anchor);
      this.refresh();
      return true;
    },

    closeMenu() { this.menu?.close(); },

    refresh() {
      if (!this.menu) return;
      const current = getSourceByKey(ctrl.mode || getSavedKey());
      this.menu.label.textContent = current.buttonLabel;
      this.menu.button.setAttribute('aria-label', '当前播放源：' + current.label + '；点击选择播放源');
      this.menu.select(current.key);
    },

    destroy() {
      this.btn?.remove();
      this.menu = null;
    },
  };

  /* ============================== Anime4K 实时渲染 ============================== */

  // Anime4K v4.0.1 的 CNN x2 (S)。保留上游 MIT 声明和模型参数。
  // https://github.com/bloc97/Anime4K/blob/v4.0.1/glsl/Upscale/Anime4K_Upscale_CNN_x2_S.glsl
  const ANIME4K_CNN = String.raw`
// MIT License

// Copyright (c) 2019-2021 bloc97
// All rights reserved.

// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:

// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.

// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

//!DESC Anime4K-v3.2-Upscale-CNN-x2-(S)-Conv-4x3x3x3
//!HOOK MAIN
//!BIND MAIN
//!SAVE conv2d_tf
//!WIDTH MAIN.w
//!HEIGHT MAIN.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (MAIN_texOff(vec2(x_off, y_off)))
vec4 hook() {
    vec4 result = mat4(-0.0057322932, 0.12928207, -0.056848746, 0.18680117, -0.0306273, 0.25602463, 0.053723164, 0.20419341, 0.0018709862, 0.022848232, -0.04105527, 0.10169034, 0.0, 0.0, 0.0, 0.0) * go_0(-1.0, -1.0);
    result += mat4(0.009471417, -0.12957802, 0.096014425, 0.21836184, 0.00021601951, -0.22997683, 0.23666254, 0.41192335, 0.021762101, 0.0047863554, 0.008233427, 0.108514786, 0.0, 0.0, 0.0, 0.0) * go_0(-1.0, 0.0);
    result += mat4(-0.01156376, -0.18988979, 0.04614705, -0.044767227, 0.01050636, -0.26426336, 0.23741047, 0.0027636609, -0.027718676, -0.14202335, -0.016650287, -0.06637125, 0.0, 0.0, 0.0, 0.0) * go_0(-1.0, 1.0);
    result += mat4(0.057809234, -0.11033858, 0.056533534, -0.06292466, 0.13880666, -0.18710336, 0.2441031, -0.25326246, 0.0032683122, -0.026437074, 0.0023248852, 7.640766e-05, 0.0, 0.0, 0.0, 0.0) * go_0(0.0, -1.0);
    result += mat4(-0.49110603, 0.4429004, -0.44015464, -0.41174838, -0.87738293, 0.7808468, -1.0929365, -0.59699076, -0.18409836, 0.185138, -0.11773224, -0.17097276, 0.0, 0.0, 0.0, 0.0) * go_0(0.0, 0.0);
    result += mat4(0.10580959, -0.055947904, -0.03431237, -0.080236495, 0.14862584, -0.15393938, -0.18872876, -0.3170681, 0.03559387, -0.003990826, 0.021298569, 0.012844483, 0.0, 0.0, 0.0, 0.0) * go_0(0.0, 1.0);
    result += mat4(-0.040715586, -0.25781113, 0.08896714, -0.1225879, -0.15790503, -0.54010904, 0.29588607, 0.10401059, 0.003413123, -0.108357325, 0.0112870345, -0.11888622, 0.0, 0.0, 0.0, 0.0) * go_0(1.0, -1.0);
    result += mat4(0.0049315444, 0.02376202, -0.08224771, 0.121118225, -0.041512914, -0.027994309, -0.585988, -0.069672115, -0.017247835, 0.0056576864, 0.04319012, 0.055003505, 0.0, 0.0, 0.0, 0.0) * go_0(1.0, 0.0);
    result += mat4(0.37521392, 0.15916082, 0.059708964, 0.19046007, 0.8120325, 0.38343868, 0.3436578, 0.5287958, 0.16570656, 0.06957687, 0.014022592, 0.074799836, 0.0, 0.0, 0.0, 0.0) * go_0(1.0, 1.0);
    result += vec4(-0.01050964, -0.00939481, 0.17684458, 0.027366742);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-CNN-x2-(S)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_tf
//!SAVE conv2d_1_tf
//!WIDTH conv2d_tf.w
//!HEIGHT conv2d_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(-0.011029496, 0.05866063, -0.09460646, -0.017664742, -0.022488879, 0.18384217, -0.00397663, -0.064733066, 0.08466802, 0.10667488, 8.0212536e-05, 0.0908869, 0.13580276, 0.00097438256, 0.12176522, -0.08218466) * go_0(-1.0, -1.0);
    result += mat4(0.16062798, -0.10190268, 0.03280682, 0.05621916, -0.009684231, -0.08464307, 0.17058301, -0.096469186, 0.1967505, -0.1450099, 0.093607284, -0.28240147, -0.21377413, 0.10079291, -0.1741522, 0.17330575) * go_0(-1.0, 0.0);
    result += mat4(-0.060160473, 0.06316997, 0.0046929033, -0.049405966, 0.13851729, 0.06830702, -0.0586872, -0.040827133, 0.007052838, -0.03576886, -0.111261636, 0.039155316, -0.07380389, -0.09369825, 0.04471156, 0.09678487) * go_0(-1.0, 1.0);
    result += mat4(-0.36683616, -0.035950605, -0.24414362, -0.009159744, 0.19335322, -0.099253505, 0.075083904, -0.00076695543, 0.65291303, -0.25599423, 0.19827642, 0.065899536, -0.07423247, -0.068967685, 0.0050554527, -0.060272824) * go_0(0.0, -1.0);
    result += mat4(-0.020688485, -0.83178276, 0.11104878, 0.26454413, 0.13655476, 0.37675047, -0.22219229, -0.01751935, 0.44552696, 0.92510307, 0.16063261, -0.62011045, 0.19366647, -0.06996067, -0.2504841, 0.00803723) * go_0(0.0, 0.0);
    result += mat4(0.0051537007, -0.057168536, -0.16110587, 0.25232598, -0.04447099, 0.11997351, 0.14808103, -0.34443566, -0.26212573, -0.21970181, 0.2724405, 0.21050811, -0.07949061, -0.064808235, -0.21208277, -0.0042361654) * go_0(0.0, 1.0);
    result += mat4(-0.0888952, -0.20169449, 0.19144905, -0.016882861, -0.013283103, 0.07552998, -0.24686803, 0.012453213, -0.065454446, -0.016123284, -0.47316182, 0.070926026, 0.09219782, 0.13118166, 0.074736096, 0.0077910526) * go_0(1.0, -1.0);
    result += mat4(0.5832154, 0.1138069, -0.039765622, 0.3182784, -0.25497997, 0.0013993139, 0.39285088, -0.48511526, -0.39891505, -0.19094779, -0.082146175, -0.20826934, 0.020590555, -0.0012490178, -0.4398621, 0.14377014) * go_0(1.0, 0.0);
    result += mat4(0.21917395, 3.4314657e-05, 0.25734863, -0.3433305, 0.015720673, 0.2676127, -0.06807297, 0.15040149, -0.23638041, -0.0050233034, -0.13666134, 0.4542111, -0.033572577, -0.08450588, -0.23341487, 0.053490847) * go_0(1.0, 1.0);
    result += mat4(-0.17482175, 0.057647135, 0.33135444, 0.0850751, -0.1718849, -0.0854123, 0.036795795, -0.13874969, -0.10903869, -0.19007301, -0.06064334, -0.03786032, -0.036696054, 0.07844446, 0.012523185, -0.01562906) * go_1(-1.0, -1.0);
    result += mat4(-0.04411997, -0.10331819, 0.10050193, 0.12406485, 0.07431592, 0.30109692, -0.17511666, -0.13263564, -0.10192587, 0.07821255, -0.22415096, 0.25552443, 0.17881326, -0.13914281, 0.109979235, -0.0016463579) * go_1(-1.0, 0.0);
    result += mat4(-0.01911644, -0.15412527, 0.028903123, 0.20831817, 0.00375175, 0.08110953, 0.074919395, -0.17581624, -0.015677985, 0.06504228, 0.08817818, -0.12518327, -0.09537373, 0.028905088, -0.051288474, 0.054334078) * go_1(-1.0, 1.0);
    result += mat4(0.2852779, -0.28924024, 0.36805123, 0.21079305, -0.28336474, 0.1679663, -0.08641141, -0.10699407, -0.16090055, 0.1287612, -0.15910125, 0.05734755, 0.15883245, 0.0053026294, 0.080674745, 0.0505137) * go_1(0.0, -1.0);
    result += mat4(0.17639062, 0.3790122, -0.19588692, -0.020314282, 0.26197383, 0.09014768, 0.19696823, -0.41025418, -0.08308115, -0.33279485, -0.22528782, 0.06172439, -0.1365661, -0.13094363, -0.005086559, 0.089024484) * go_1(0.0, 0.0);
    result += mat4(0.05262993, 0.0006296959, 0.1657725, -0.32591924, 0.12126701, 0.061543245, -0.10526848, 0.041583937, 0.094976954, 0.09416157, -0.22019257, -0.058390073, -0.2073888, 0.057273377, 0.19558284, 0.004208022) * go_1(0.0, 1.0);
    result += mat4(0.30005738, 0.18478931, -0.23342943, 0.22455733, -0.016488122, 0.099634305, 0.31620836, -0.15731157, 0.09595808, 0.0013774688, 0.48273298, -0.07027936, -0.18764344, -0.26194447, -0.11794225, -0.012173601) * go_1(1.0, -1.0);
    result += mat4(0.117986746, -0.13846518, -0.019614812, -0.3011192, 0.5501164, 0.3408611, -0.40090847, 0.15706886, 0.13050972, 0.051776595, 0.20792943, 0.23389706, -0.22965533, -0.053367328, 0.3911586, -0.032988597) * go_1(1.0, 0.0);
    result += mat4(0.054753624, -0.008485731, -0.2451672, 0.17528129, 0.13657846, 0.010480436, 0.07651423, -0.43316832, 0.12736236, 0.13804524, 0.12529011, -0.30946237, -0.14423579, 0.08403089, 0.24335162, 0.057288036) * go_1(1.0, 1.0);
    result += vec4(0.012077211, 0.013045883, 0.0380778, -0.02908858);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-CNN-x2-(S)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_1_tf
//!SAVE conv2d_2_tf
//!WIDTH conv2d_1_tf.w
//!HEIGHT conv2d_1_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_1_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_1_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(-0.036115196, -0.06971895, -0.07508942, 0.016036168, 0.12120111, 0.24536026, 0.044755507, -0.20663576, 0.029635755, -0.15427187, 0.027148994, -0.20795093, 0.10170582, 0.077919215, 0.66063017, -0.4632968) * go_0(-1.0, -1.0);
    result += mat4(-0.0052889925, -0.019060908, -0.08660142, -0.022095207, -0.08097976, -0.015142803, -0.18552722, -0.078493506, -0.16293915, -0.20099808, -0.08370822, 0.3701389, 0.09094984, 0.2487225, 0.24338846, 0.044003833) * go_0(-1.0, 0.0);
    result += mat4(-0.061406493, -0.017232792, -0.10917424, 0.11203319, 0.040699825, -0.019294346, 0.084953666, -0.018133596, 0.07209552, 0.016069936, 0.17805555, -0.089537814, 0.15809004, 0.1027023, 0.15044671, -0.15530108) * go_0(-1.0, 1.0);
    result += mat4(0.0948676, -0.040305693, -0.005591629, -0.048048403, -0.07547777, 0.056606572, 0.021390207, 0.32600567, -0.20805131, -0.099587254, 0.029613169, 0.0092129605, -0.29429698, -0.09898621, 0.44470885, -0.89487344) * go_0(0.0, -1.0);
    result += mat4(-0.122259885, 0.11445877, 0.06666907, 0.1869428, -0.1553992, -0.1658741, 0.2988138, -0.57746625, -0.34609964, 0.11169158, -0.41877756, 0.38075635, 0.21293911, 0.09640372, -0.12754214, -0.08026104) * go_0(0.0, 0.0);
    result += mat4(0.15128808, 0.050087795, 0.09219755, -0.18080945, 0.0044571217, -0.046019405, -0.1289922, 0.20305426, 0.19601224, 0.04667917, 0.17465587, 0.027672665, 0.18441725, 0.06845396, 0.11288585, -0.23283863) * go_0(0.0, 1.0);
    result += mat4(-0.072962, -0.06639447, 0.049347494, -0.1386401, 0.10396071, 0.08187777, -0.04280746, 0.07390891, 0.06628344, 0.037797406, 0.021885803, -0.013147403, 0.22376558, 0.36243078, 0.12874891, -0.0023783944) * go_0(1.0, -1.0);
    result += mat4(0.074945286, 0.16045591, -0.11798349, 0.12910712, 0.054760084, -0.095626175, -0.047832094, 0.03493912, 0.11817307, 0.037452437, -0.14301221, -0.027356789, -0.052390423, 0.11373512, 0.07686775, 0.010008694) * go_0(1.0, 0.0);
    result += mat4(-0.023999173, -0.091900624, 0.02388157, 0.03173873, 0.0065633506, -0.033716757, -0.1198324, 0.12057766, 0.026465805, -0.07517131, -0.07760598, 0.060463097, 0.07345541, 0.046037503, 0.21101558, -0.26785463) * go_0(1.0, 1.0);
    result += mat4(0.15544604, -0.03902825, 0.04630384, -0.25173616, -0.0691359, 0.07476507, 0.009071253, 0.089964196, -0.26539803, -0.3958477, -0.22155671, 0.20735882, -0.105860494, -0.003996804, -0.044815883, 0.39544627) * go_1(-1.0, -1.0);
    result += mat4(0.6169709, 0.23717614, -0.37884676, -0.7484867, 0.020169826, -0.30718836, 1.0965588, -0.20711036, -0.39149985, -0.06843563, -0.06522909, 0.103805855, 0.03265825, -0.15137726, 0.12837899, -0.01294922) * go_1(-1.0, 0.0);
    result += mat4(-0.23638196, -0.4560866, -0.11948684, -0.1464144, 0.10690008, 0.007835961, 0.11864342, -0.13101323, -0.16509797, 0.075027354, 0.08122998, 0.13451207, 0.0011890623, 0.052157886, 0.08372405, -0.07085038) * go_1(-1.0, 1.0);
    result += mat4(-0.21997726, -0.16488647, -0.0291317, 0.17997476, 0.1493211, 0.027494298, 0.0034613227, -0.3207727, 0.18699001, 0.14728633, -0.042895135, -0.07612043, 0.125076, -0.14714554, -0.03480009, -0.22753975) * go_1(0.0, -1.0);
    result += mat4(-0.5342686, -0.7426105, -0.38294584, 0.42549992, 0.46053204, 0.7867879, 0.106234804, -0.041163098, 0.5198579, -0.5219404, 0.14809476, -0.41802374, 0.06810794, -0.15122683, -0.047409, 0.13178343) * go_1(0.0, 0.0);
    result += mat4(-0.50428164, 0.18220626, 0.35510704, -0.081787474, 0.03155813, 0.019284263, 0.0032388573, -0.20513348, -0.05385551, 0.17803182, -0.26206362, 0.2870375, 0.008557827, 0.08401449, -0.027598893, -0.010791235) * go_1(0.0, 1.0);
    result += mat4(0.16657415, 0.067647465, 0.093076974, -0.14438486, -0.10017002, 0.0022367141, 0.03250936, -0.052794546, -0.009178676, -0.019673595, -0.0016697067, -0.15424626, -0.112123474, -0.11079971, 0.011987111, -0.11747758) * go_1(1.0, -1.0);
    result += mat4(-0.023021797, -0.058703423, -0.037978355, -0.062433913, -0.13130441, 0.048656322, 0.056839373, 0.109036915, -0.07823158, 0.14785293, 0.058555078, -0.11679035, -0.14002073, 0.07395252, 0.098268874, -0.06710464) * go_1(1.0, 0.0);
    result += mat4(0.14906375, 0.030001195, -0.10338215, 0.0662968, -0.161953, -0.13682815, 0.09563142, 0.009514228, -0.009491218, 0.06737101, -0.1393389, 0.15231515, -0.073147796, 0.00767062, 0.028675212, 0.014213088) * go_1(1.0, 1.0);
    result += vec4(0.018736731, -0.0026039074, 0.050130025, -0.055364225);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-CNN-x2-(S)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_2_tf
//!SAVE conv2d_last_tf
//!WIDTH conv2d_2_tf.w
//!HEIGHT conv2d_2_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_2_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_2_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(0.019100675, -0.014241565, 0.004667036, -0.03865062, 0.106731094, 0.026099661, 0.014594411, -0.011881356, 0.0040967264, -0.004626336, 0.006469508, 0.010875305, -0.033909045, -0.085905954, 0.07861378, 0.019452631) * go_0(-1.0, -1.0);
    result += mat4(0.20777655, -0.060354974, 0.0023840065, -0.064121604, -0.17397617, 0.019293457, -0.09707183, 0.080641985, 0.01025124, -0.017382381, 0.008661793, -0.010995665, 0.21943407, -0.115574986, 0.14471593, -0.068836235) * go_0(-1.0, 0.0);
    result += mat4(0.057942886, -0.06311754, 0.2253396, -0.04159292, -0.020731755, 0.007877151, 0.041525815, 0.025278691, 0.03041967, -0.025137542, 0.024364179, -0.024543528, 0.029438615, -0.015506873, 0.081686, -0.07812221) * go_0(-1.0, 1.0);
    result += mat4(0.054237515, 0.0676094, -0.0047708177, 0.0043467237, -0.10032304, -0.020498628, 0.04240586, 0.07272254, 0.0784221, 0.017945962, -0.022310399, -0.013134622, 0.015638694, -0.10001543, 0.1043031, 0.05898838) * go_0(0.0, -1.0);
    result += mat4(-0.021652509, 0.35796642, 0.059497777, 0.23948468, 0.15454951, -0.10017235, -0.19072174, -0.44812536, -0.03974552, 0.04529369, 0.22207436, 0.026222564, -0.09705454, 0.5623026, -0.3354105, -0.017278556) * go_0(0.0, 0.0);
    result += mat4(-0.053682446, -0.03411237, -0.09399936, 0.15128824, -0.07463, -0.042020727, 0.0031783928, 0.13481957, -0.07731454, 0.044114403, -0.23085599, 0.060444202, -0.15015422, 0.0018040676, -0.18684982, 0.2812511) * go_0(0.0, 1.0);
    result += mat4(0.0029329916, 0.001596018, 0.0007512241, 0.016544111, -0.04876942, -0.05272409, 0.037884697, 0.049948208, 0.015518177, 0.11368592, -0.03815777, -0.013149978, -0.027638039, 0.107719295, -0.04115787, 0.02745414) * go_0(1.0, -1.0);
    result += mat4(0.016691081, 0.010204119, 0.04078854, 0.01613337, 0.03325829, 0.0114824055, -0.017286912, -0.07284126, -0.110984206, -0.21041764, 0.0089543555, 0.18986733, 0.01537506, -0.2059135, 0.029074017, 0.013117443) * go_0(1.0, 0.0);
    result += mat4(0.013965926, 0.029871881, 0.0034499036, -0.011343668, 0.022120327, -0.0068748263, 0.009324342, -0.039081004, 0.08032371, 0.050809264, 0.035050742, -0.2032847, 0.06305391, -0.021958945, 0.038569167, -0.22465245) * go_0(1.0, 1.0);
    result += mat4(0.046307724, -0.012419472, 0.007673863, -0.042344846, 0.011042414, 0.016994251, -0.018166406, -0.016955731, -0.13240299, 0.01768431, -0.027607648, 0.0699927, -0.02840628, 0.004414203, 0.0049618417, 0.011084679) * go_1(-1.0, -1.0);
    result += mat4(-0.119954154, -0.007455482, -0.031108133, -0.009946449, 0.0077065965, 0.01660345, 0.032943666, 0.016376585, 0.10273124, 0.1556573, -0.24643841, 0.107307844, -0.068235755, 0.0561896, -0.0104672015, 0.042693343) * go_1(-1.0, 0.0);
    result += mat4(-0.01634601, 0.04195375, -0.10401894, 0.047641944, -0.034602515, -0.0034419263, -0.010457858, 0.015194475, -0.03962551, -0.030031368, 0.16036317, 0.019283568, -0.05877721, 0.016504882, -0.15523468, 0.018161612) * go_1(-1.0, 1.0);
    result += mat4(-0.08083991, 0.0024665035, -0.049373373, 0.030371357, 0.0113322195, -0.014676956, 0.011646689, -0.01142667, 0.124930486, 0.06625774, -0.045840867, -0.009693036, -0.012649251, -0.07388084, 0.008790075, 0.0013844534) * go_1(0.0, -1.0);
    result += mat4(-0.33941835, -0.2763476, -0.118311435, -0.063535266, 0.20936015, 0.13731301, 0.13443594, 0.07464433, 0.059650812, -0.36973104, 0.16444235, -0.37082872, 0.06432777, -0.18283032, -0.044489607, -0.13895285) * go_1(0.0, 0.0);
    result += mat4(0.13533665, 0.08268915, -0.03675727, -0.14348659, 0.0186255, -0.05051692, 0.056702953, 0.0061717895, 0.047663026, -0.088188455, 0.23254345, -0.014015464, 0.08400204, -0.0073777726, 0.2202068, -0.12366078) * go_1(0.0, 1.0);
    result += mat4(0.04361004, 0.046543695, 0.0064863074, -0.03358146, -0.022602187, 0.018138997, -0.011071864, 0.010244091, -0.019814799, -0.17250171, 0.040823266, -0.040131986, 0.010125854, 0.020660749, 0.0020435036, -0.010819304) * go_1(1.0, -1.0);
    result += mat4(-0.004810193, -0.11286074, 0.051985834, 0.04788631, -0.023950428, 0.036145125, -0.038203828, 0.052401308, 0.022986965, 0.26420745, -0.06076917, -0.09252999, 0.03164547, 0.15652153, -0.037934, -0.0035418556) * go_1(1.0, 0.0);
    result += mat4(0.03358366, -0.005219482, 0.007060882, -0.06569114, -0.02941682, 0.00966056, -0.0153679885, 0.019905418, -0.107232265, -0.03405676, -0.044340115, 0.26892832, -0.04723829, -0.02589829, 0.004563232, 0.19318114) * go_1(1.0, 1.0);
    result += vec4(-0.00346731, -0.0046263863, -0.004627155, -0.0057769152);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-CNN-x2-(S)-Depth-to-Space
//!HOOK MAIN
//!BIND MAIN
//!BIND conv2d_last_tf
//!SAVE MAIN
//!WIDTH conv2d_last_tf.w 2 *
//!HEIGHT conv2d_last_tf.h 2 *
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
vec4 hook() {
    vec2 f0 = fract(conv2d_last_tf_pos * conv2d_last_tf_size);
    ivec2 i0 = ivec2(f0 * vec2(2.0));
    float c0 = conv2d_last_tf_tex((vec2(0.5) - f0) * conv2d_last_tf_pt + conv2d_last_tf_pos)[i0.y * 2 + i0.x];
    float c1 = c0;
    float c2 = c1;
    float c3 = c2;
    return vec4(c0, c1, c2, c3) + MAIN_tex(MAIN_pos);
}
`;

  // Anime4K v4.0.1 的 Upscale+Denoise CNN x2 (S)，用于低清档的联合去噪与放大。
  // https://github.com/bloc97/Anime4K/blob/v4.0.1/glsl/Upscale%2BDenoise/Anime4K_Upscale_Denoise_CNN_x2_S.glsl
  const ANIME4K_DENOISE = String.raw`
// MIT License

// Copyright (c) 2019-2021 bloc97
// All rights reserved.

// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:

// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.

// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

//!DESC Anime4K-v3.2-Upscale-Denoise-CNN-x2-(S)-Conv-4x3x3x3
//!HOOK MAIN
//!BIND MAIN
//!SAVE conv2d_tf
//!WIDTH MAIN.w
//!HEIGHT MAIN.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (MAIN_texOff(vec2(x_off, y_off)))
vec4 hook() {
    vec4 result = mat4(6.5515305e-05, 0.09565814, -0.0022499533, 0.14627136, -0.0065872427, 0.1441769, 0.17772098, 0.16298898, 0.03727593, 0.02010636, 0.013131043, 0.07891907, 0.0, 0.0, 0.0, 0.0) * go_0(-1.0, -1.0);
    result += mat4(0.029612074, -0.01204274, 0.07698074, 0.3855172, 0.0045466167, -0.0859741, 0.26930287, 0.67549795, -0.036623597, 0.051749162, -0.04714053, 0.16092339, 0.0, 0.0, 0.0, 0.0) * go_0(-1.0, 0.0);
    result += mat4(-0.030328937, -0.15884648, 0.0082092965, -0.05052196, 0.041409027, -0.23017453, 0.31568366, 0.05136558, -0.0106390705, -0.12503141, -0.07030922, -0.08512375, 0.0, 0.0, 0.0, 0.0) * go_0(-1.0, 1.0);
    result += mat4(0.059616547, -0.12322959, 0.058520414, -0.039292034, 0.08059592, -0.22441447, 0.15380386, -0.17675085, -0.009270574, 0.034731936, -0.048767723, 0.025933916, 0.0, 0.0, 0.0, 0.0) * go_0(0.0, -1.0);
    result += mat4(-0.4495482, 0.37551787, -0.4227873, -0.4890034, -0.9007091, 0.7524192, -1.271679, -0.68366605, -0.07302573, 0.09378561, 0.010367829, -0.24593607, 0.0, 0.0, 0.0, 0.0) * go_0(0.0, 0.0);
    result += mat4(0.12684742, -0.11042779, 0.01793761, 0.06982078, 0.12901784, -0.10123104, -0.2129385, -0.15062876, 0.019824497, -0.015181707, 0.070795976, 0.13549626, 0.0, 0.0, 0.0, 0.0) * go_0(0.0, 1.0);
    result += mat4(-0.036070887, -0.2733308, 0.05836442, -0.06817092, -0.08980838, -0.514616, 0.2965783, 0.103823625, -0.015213521, -0.16376303, 0.0017071419, -0.0922202, 0.0, 0.0, 0.0, 0.0) * go_0(1.0, -1.0);
    result += mat4(-0.053406045, 0.011273207, -0.05544644, 0.09432561, -0.04143601, -0.0783786, -0.39899537, 0.040322974, -0.046442945, 0.052499074, 0.03397099, 0.05516481, 0.0, 0.0, 0.0, 0.0) * go_0(1.0, 0.0);
    result += mat4(0.35976252, 0.197882, 0.031213427, -0.02211337, 0.7940331, 0.327452, 0.30120966, 0.03181121, 0.13782893, 0.060073618, -0.00940469, -0.0358819, 0.0, 0.0, 0.0, 0.0) * go_0(1.0, 1.0);
    result += vec4(-0.004601904, -0.0030944077, 0.14569537, -0.016794242);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-Denoise-CNN-x2-(S)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_tf
//!SAVE conv2d_1_tf
//!WIDTH conv2d_tf.w
//!HEIGHT conv2d_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(-0.103708945, -0.050891697, -0.2067834, -0.033582103, -0.08676132, 0.15528207, -0.10070597, -0.13641205, 0.030959459, 0.12798834, -0.058627255, -0.008511715, 0.023304658, -0.027084433, 0.120355256, -0.023104342) * go_0(-1.0, -1.0);
    result += mat4(0.0550643, -0.26851672, 0.11073926, 0.21989855, 0.012853378, 0.028077757, 0.073306665, -0.04551125, 0.16005373, -0.018154016, -0.12347146, -0.07590073, -0.10193998, 0.084696375, 0.04041413, -0.030883553) * go_0(-1.0, 0.0);
    result += mat4(-0.04816972, 0.0804637, 0.0071406, -0.08482986, 0.11176785, 0.060121994, -0.047804814, -0.036170192, 0.01989302, -0.12537469, -0.16283676, 0.19132937, -0.052577138, -0.005143432, 0.045614418, 0.04198543) * go_0(-1.0, 1.0);
    result += mat4(-0.33660156, 0.036350835, -0.4623589, -0.04140598, 0.2436438, -0.044735093, 0.20876355, -0.004252532, 0.81046224, -0.18550895, 0.32743093, 0.109012894, -0.34675312, -0.03464997, -0.09489919, -0.07961427) * go_0(0.0, -1.0);
    result += mat4(-0.08862038, -0.8168393, 0.03584266, 0.32159033, 0.06634099, 0.2985745, -0.18204363, -0.016070427, 0.35503992, 1.1388919, 0.16171643, -0.63834023, -0.0037699202, -0.27919513, -0.20949292, 0.03270466) * go_0(0.0, 0.0);
    result += mat4(0.021701936, -0.04537874, -0.05514495, 0.23225744, 0.024968185, 0.1816845, 0.03485249, -0.28249854, -0.37759346, -0.3225813, 0.021595621, 0.17104608, -0.0044055753, 0.01621266, -0.015169225, 0.08956203) * go_0(0.0, 1.0);
    result += mat4(-0.033255238, -0.110517226, 0.10664505, 0.019566126, -0.0695305, 0.059743922, -0.19161415, -0.024217626, -0.08578889, -0.16358584, -0.23050265, -0.004697784, -0.060790297, 0.1174991, 0.08205285, -0.011846926) * go_0(1.0, -1.0);
    result += mat4(0.6119327, 0.0791928, -0.118774265, 0.42233524, -0.16248553, -0.017692063, 0.13530938, -0.3207985, -0.147722, -0.24525681, 0.05243329, -0.38583818, 0.5147888, -0.072632834, -0.6014986, 0.26713687) * go_0(1.0, 0.0);
    result += mat4(0.23735437, -0.032110002, 0.17445332, -0.3272264, 0.020623574, 0.26734766, -0.16806662, 0.0796467, -0.34921628, 0.016648084, -0.14200358, 0.59190625, 0.13177821, 0.11139572, -0.14972521, -0.16784541) * go_0(1.0, 1.0);
    result += mat4(-0.047283772, -0.003196778, 0.44890094, 0.14619343, -0.17113213, -0.068454474, 0.07681565, -0.04306807, -0.0022641511, -0.20954822, 0.0344229, 0.014815744, -0.010632933, 0.13355999, -0.0860752, -0.069001146) * go_1(-1.0, -1.0);
    result += mat4(0.11664345, 0.099102855, 0.1642523, 0.047408774, 0.038490184, 0.16064398, -0.08694127, -0.2149453, -0.1413128, -0.06531084, -0.10105762, 0.19743964, 0.10458527, -0.04133969, 0.1425028, -0.013283083) * go_1(-1.0, 0.0);
    result += mat4(0.0138432095, -0.20053013, 0.079355195, 0.273772, 0.05484276, 0.13891658, 0.16240036, -0.25245088, 0.011192391, 0.104164094, 0.08112111, -0.250435, -0.0559613, -0.031029798, -0.015725998, 0.09240792) * go_1(-1.0, 1.0);
    result += mat4(0.18754779, -0.33171803, 0.34917468, 0.29074225, -0.37954012, 0.20898043, -0.24973525, -0.13707505, -0.31585664, 0.13607393, -0.29118514, 0.015055187, 0.18549949, -0.06351915, 0.2823401, -0.00019733967) * go_1(0.0, -1.0);
    result += mat4(0.10060476, 0.2883022, -0.15810104, -0.041112892, 0.31050095, 0.18517002, 0.020033397, -0.35919502, -0.17903808, -0.43506318, -0.14783014, 0.20092726, -0.002020754, 0.13320895, 0.040995706, 0.052643474) * go_1(0.0, 0.0);
    result += mat4(-0.014892139, 0.005828587, 0.044784732, -0.27272886, 0.21069369, 0.044396695, -0.03411123, 0.031441864, 0.17224072, 0.1708587, -0.00729118, -0.13070418, -0.19128975, -0.09342688, -0.051133234, -0.089075714) * go_1(0.0, 1.0);
    result += mat4(0.08799108, 0.04157696, -0.15010124, 0.26832178, -0.0040120087, 0.040308744, 0.17632529, -0.09464763, 0.07786305, 0.038288828, 0.40799135, 0.037377868, -0.049877923, -0.25080636, 0.00068664295, 0.0013101585) * go_1(1.0, -1.0);
    result += mat4(0.0353459, -0.21445732, 0.112647906, -0.3513759, 0.16887255, 0.3224789, -0.17073384, 0.10875396, 0.18919177, 0.14288992, 0.07364533, 0.20205943, -0.34363645, -0.3520186, 0.6763608, -0.19051236) * go_1(1.0, 0.0);
    result += mat4(-0.032245517, 0.039594565, -0.11825768, 0.16509856, 0.11749939, -0.005166539, 0.10740687, -0.3794017, 0.12722437, 0.14066173, 0.08025407, -0.34773758, -0.027300838, -0.08963159, 0.29774833, 0.053532287) * go_1(1.0, 1.0);
    result += vec4(0.022899346, 0.033619333, 0.030674957, -0.017047008);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-Denoise-CNN-x2-(S)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_1_tf
//!SAVE conv2d_2_tf
//!WIDTH conv2d_1_tf.w
//!HEIGHT conv2d_1_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_1_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_1_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(-0.0714004, -0.0545495, -0.050848898, 0.04724593, 0.2214181, 0.26353878, 0.07314053, -0.18771721, 0.06282607, -0.03720548, 0.020577375, -0.08951135, 0.40820515, 0.012179098, 0.52947706, -0.48448065) * go_0(-1.0, -1.0);
    result += mat4(0.10311368, -0.10970221, 0.07008208, -0.07143153, 0.073753305, 0.03786335, -0.4312538, -0.17680745, -0.15527713, -0.06711554, -0.21828765, 0.27252844, -0.0025433605, 0.31595528, -0.06065309, 0.059542265) * go_0(-1.0, 0.0);
    result += mat4(-0.036736265, 0.08704119, -0.06530063, 0.04546563, 0.010335546, -0.040761005, -0.021500558, 0.104531065, 0.094652064, -0.05088704, 0.14768088, -0.08585825, 0.057680476, 0.09885713, 0.18074304, -0.14277679) * go_0(-1.0, 1.0);
    result += mat4(-0.04810641, -0.01735864, -0.06405213, 0.04889552, -0.011552542, -0.04617259, 0.023976233, 0.27587202, -0.117965676, -0.07052052, -0.030583147, -0.036600694, -0.08542387, -0.053850796, 0.27242282, -0.73792183) * go_0(0.0, -1.0);
    result += mat4(-0.1340838, 0.1256252, -0.040528856, 0.13554344, -0.13733707, -0.14641404, 0.42666963, -0.4933124, -0.34908, 0.054332364, -0.2768947, 0.44689894, 0.42182985, -0.027279109, -0.17136064, -0.009496184) * go_0(0.0, 0.0);
    result += mat4(0.075086355, -0.025501372, 0.02172236, -0.052761186, -0.055753034, -0.028023237, -0.08829973, 0.14333946, 0.062496934, 0.034493748, 0.17640088, -0.084869936, 0.21283653, 0.1184779, 0.0016387368, -0.14988145) * go_0(0.0, 1.0);
    result += mat4(0.054841094, 0.040639404, -0.025044259, -0.071105786, -0.07473824, -0.04719771, 0.016553668, -0.10028357, 0.009365985, -0.0133521445, 0.022320358, -0.09318326, 0.17342545, 0.19281831, 0.16737404, -0.09583887) * go_0(1.0, -1.0);
    result += mat4(-0.03950585, 0.091417804, -0.021395942, 0.08735149, -0.029363452, -0.04763804, -0.1430701, 0.15344201, -0.006604305, 0.05897304, -0.13595524, 0.083323576, 0.008187976, 0.12946083, 0.14983748, -0.08178542) * go_0(1.0, 0.0);
    result += mat4(-0.00046765045, -0.07914878, 0.03529457, -0.007752294, -0.10084779, -0.1531338, -0.1408283, 0.20638838, 0.01466853, -0.059309185, -0.11161097, 0.08481583, 0.090416916, 0.081118226, 0.08677104, -0.20095336) * go_0(1.0, 1.0);
    result += mat4(0.3200496, -0.049090706, 0.11554867, -0.11949655, -0.18064958, 0.0012254696, -0.032284267, 0.00076361356, -0.13239916, -0.13838826, -0.20345089, 0.00692921, -0.2271236, -0.07132879, -0.097703665, 0.29881954) * go_1(-1.0, -1.0);
    result += mat4(0.4095371, 0.3008338, -0.43109173, -0.495734, 0.15016843, -0.3890023, 1.0669806, -0.20876339, -0.32241493, -0.10387533, -0.018227777, 0.1349976, -0.0019588785, -0.19263229, 0.38952798, 0.08135965) * go_1(-1.0, 0.0);
    result += mat4(0.01517036, -0.51562387, -0.13939962, -0.23287989, 0.09597558, 0.017624658, 0.16989397, -0.09395267, -0.29612765, 0.11843327, -0.07493133, 0.14523852, 0.040488124, 0.016568637, 0.10204776, -0.13137013) * go_1(-1.0, 1.0);
    result += mat4(-0.1512155, -0.12732185, 0.08002965, 0.024762904, 0.05106389, 0.011125884, -0.043196492, -0.17617282, 0.09791206, 0.120643355, 0.075500526, 0.10948051, 0.04969893, -0.20776172, -0.06905779, -0.20245977) * go_1(0.0, -1.0);
    result += mat4(-0.41836104, -0.82896453, -0.20962712, 0.7804863, 0.17322528, 0.53994787, -0.18730208, -0.021233026, 0.7417944, -0.4544313, 0.23165174, -0.63969344, 0.09383021, -0.046137553, -0.07796646, 0.11413524) * go_1(0.0, 0.0);
    result += mat4(-0.32532063, 0.09456587, 0.43708017, -0.40595353, 0.061229162, 0.006663704, -0.19821976, 0.07661682, -0.21427135, 0.17748164, -0.31958643, 0.3883502, 0.068938896, 0.022886515, 0.022923468, -0.04269318) * go_1(0.0, 1.0);
    result += mat4(0.23775512, 0.04026384, 0.12276414, -0.2545085, 0.0894177, 0.115443565, 0.029124375, 0.08887401, -0.0057824687, 0.017655179, -0.025270017, -0.06643964, 0.01316084, 0.024039604, 0.034566984, -0.12682836) * go_1(1.0, -1.0);
    result += mat4(0.036596492, 0.22772355, -0.05508538, -0.18005793, -0.06432669, -0.037058707, 0.2718052, -0.10313161, 0.016055575, 0.051271006, -0.038919963, -0.036601298, -0.019457681, 0.03805731, 0.03252896, -0.07179724) * go_1(1.0, 0.0);
    result += mat4(0.15046261, 0.13090402, -0.023847125, -0.039356075, 0.045424663, -0.20594294, 0.2154043, -0.18429665, -0.07969159, 0.08719893, -0.057626463, 0.08344988, -0.018651528, 0.047302175, 0.060727824, -0.035960387) * go_1(1.0, 1.0);
    result += vec4(0.04921464, -0.0011432811, 0.062071066, -0.06594219);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-Denoise-CNN-x2-(S)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_2_tf
//!SAVE conv2d_last_tf
//!WIDTH conv2d_2_tf.w
//!HEIGHT conv2d_2_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_2_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_2_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(-0.04508749, 0.00222134, 0.013338363, -0.0067310617, 0.099346675, 0.05804196, 0.018694466, -0.008126048, 0.007771997, -0.0072556734, -0.008293339, 0.001518462, -0.06296499, -0.064195156, 0.0727399, 0.044078834) * go_0(-1.0, -1.0);
    result += mat4(0.20800652, -0.016071903, -0.08095607, -0.03472411, -0.20690396, 0.061331827, -0.10627648, 0.12838624, 0.036534917, -0.006113497, 0.029266752, -0.002263159, 0.2937966, -0.05544609, 0.14546311, -0.01290958) * go_0(-1.0, 0.0);
    result += mat4(0.07792222, -7.288649e-05, 0.2800036, 0.019709835, -0.010950291, 0.021879988, 0.037608813, 0.055267945, 0.018646395, -0.016691998, 0.03787624, -0.006547077, 0.03214097, -0.018541625, 0.12142825, -0.070806496) * go_0(-1.0, 1.0);
    result += mat4(-0.009798109, -0.06606263, 0.0010101331, 0.009924258, -0.10272075, -0.07983353, 0.028398676, 0.04967719, 0.12467993, 0.06775066, 0.017111637, 0.012814711, 0.0031143876, -0.0902014, 0.11242646, 0.076476306) * go_0(0.0, -1.0);
    result += mat4(0.07650971, 0.35096344, 0.0612814, 0.06036218, 0.253547, -0.0460987, -0.11145313, -0.48844674, -0.050644107, 0.038706005, 0.19390784, 0.035322774, -0.010191005, 0.58071, -0.2856661, -0.009533105) * go_0(0.0, 0.0);
    result += mat4(-0.071486905, -0.036179904, -0.07303894, 0.19301178, -0.11499898, -0.024847068, -0.0027055284, 0.20373714, -0.09671404, -0.020897992, -0.25572056, -0.008931707, -0.13582602, -0.006546881, -0.16154496, 0.26454738) * go_0(0.0, 1.0);
    result += mat4(0.005463064, 0.006769753, 0.0039625713, 0.014121269, -0.068200685, -0.057850275, 0.008622973, 0.061149873, 0.017436448, 0.11660872, -0.02994459, 0.008590145, -0.03223439, 0.052557915, -0.011846354, 0.03523357) * go_0(1.0, -1.0);
    result += mat4(-0.00015264735, 0.0012872831, 0.021878848, 0.022240406, 0.01822283, -0.008284247, -0.018443186, -0.04997753, -0.111760505, -0.20911667, 0.006166832, 0.14597091, 0.02305932, -0.16312876, 0.023375351, -0.028755601) * go_0(1.0, 0.0);
    result += mat4(0.013701143, 0.010794129, 0.0024321147, -0.018976321, 0.0365032, -0.006783485, 0.01046472, -0.08473902, 0.057523903, 0.029831914, 0.0040916028, -0.2046352, 0.03542, -0.034598, 0.0031058635, -0.20746285) * go_0(1.0, 1.0);
    result += mat4(0.09283864, -0.0035849356, 0.013190911, -0.035437535, 0.035798516, 0.022954805, -0.0029692063, -0.006633743, -0.13456796, -0.011448714, 0.011536131, 0.046695728, -0.0359048, -0.01144856, -0.0027279712, 0.0065755467) * go_1(-1.0, -1.0);
    result += mat4(-0.14295974, -0.0034393691, 0.0051469817, -0.021334402, -0.05882422, -0.003004241, 0.011182507, 0.0015169785, 0.08474255, 0.1255887, -0.23984577, 0.07119401, -0.12547183, 0.038449038, 0.007738907, 0.031506266) * go_1(-1.0, 0.0);
    result += mat4(-0.028237654, 0.010254326, -0.11843009, 0.03034298, -0.038323015, 0.0026470951, -0.060652684, 0.0022312272, -0.022539174, -0.01008126, 0.14868541, 0.02881852, -0.05327277, -0.012296453, -0.21280704, -0.021286633) * go_1(-1.0, 1.0);
    result += mat4(-0.034825645, 0.0877418, -0.009103147, 0.041650586, 0.0135769, -0.005229229, 0.00082947424, -0.0020421906, 0.12402267, 0.007698874, -0.056337915, -0.006580138, -0.018867968, -0.08487179, -0.020938644, -0.029210499) * go_1(0.0, -1.0);
    result += mat4(-0.37082648, -0.30321857, -0.22912364, -0.07368761, 0.15169628, 0.0013253551, 0.09232649, 0.011408914, 0.06347244, -0.377988, 0.13980117, -0.41065913, -0.00040237256, -0.23220152, -0.03643865, -0.10101427) * go_1(0.0, 0.0);
    result += mat4(0.10692653, 0.049867555, -0.011915118, -0.10688069, 0.042109665, -0.017163716, 0.10852331, -0.0088934945, 0.06780516, -0.017808875, 0.26564032, 0.0523693, 0.099033475, 0.042864073, 0.18299587, -0.13503626) * go_1(0.0, 1.0);
    result += mat4(0.07014404, 0.08841395, 0.01895322, 0.0036451078, -0.00933168, 0.044764042, -0.0034986525, 0.010701783, -0.043601245, -0.1375109, 0.0039965697, -0.054331, 0.018830067, 0.040386382, 0.007759782, -0.012478715) * go_1(1.0, -1.0);
    result += mat4(0.024152381, -0.11462646, 0.07005155, 0.0424638, -0.0048070764, 0.06089261, -0.036675487, 0.057459857, 0.02478629, 0.2926517, -0.08248396, -0.053960845, 0.013205341, 0.09851673, -0.04310949, -0.001428641) * go_1(1.0, 0.0);
    result += mat4(0.016168298, 0.009701502, 0.0064305146, -0.068672284, -0.044653386, -0.016051823, -0.015055443, 0.032019246, -0.0829852, -0.011304939, 0.0023902296, 0.30322486, -0.023831543, -0.0046928846, 0.026961725, 0.16314326) * go_1(1.0, 1.0);
    result += vec4(-0.0031417734, -0.002754766, -0.004053268, -0.003937834);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-Denoise-CNN-x2-(S)-Depth-to-Space
//!HOOK MAIN
//!BIND MAIN
//!BIND conv2d_last_tf
//!SAVE MAIN
//!WIDTH conv2d_last_tf.w 2 *
//!HEIGHT conv2d_last_tf.h 2 *
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
vec4 hook() {
    vec2 f0 = fract(conv2d_last_tf_pos * conv2d_last_tf_size);
    ivec2 i0 = ivec2(f0 * vec2(2.0));
    float c0 = conv2d_last_tf_tex((vec2(0.5) - f0) * conv2d_last_tf_pt + conv2d_last_tf_pos)[i0.y * 2 + i0.x];
    float c1 = c0;
    float c2 = c1;
    float c3 = c2;
    return vec4(c0, c1, c2, c3) + MAIN_tex(MAIN_pos);
}
`;

  const ANIME4K_VERTEX = `#version 300 es
out vec2 uv;
void main() {
  uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`;
  const ANIME4K_FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 uv;
out vec4 color;
uniform bool flipY;
vec2 position() { return flipY ? vec2(uv.x, 1.0 - uv.y) : uv; }
`;

  class Anime4KRenderer {
    constructor(video, { canRender, onWaiting, onFrame, onError }) {
      this.video = video;
      this.canRender = canRender;
      this.onWaiting = onWaiting;
      this.onFrame = onFrame;
      this.onError = onError;
      this.canvas = document.createElement('canvas');
      this.canvas.className = 'iwsrc-anime4k';
      this.canvas.hidden = true;
      this.canvas.setAttribute('aria-hidden', 'true');
      this.canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none;';
      video.after(this.canvas);
      this.events = new AbortController();
      this.programs = [];
      this.textures = [];
      this.frame = null;
      this.videoFrames = typeof video.requestVideoFrameCallback === 'function';
      this.lastTime = -1;
    }

    start() {
      const signal = this.events.signal;
      const refresh = () => this.update(true);
      for (const event of ['loadeddata', 'resize', 'seeked', 'play', 'pause']) {
        this.video.addEventListener(event, refresh, { signal });
      }
      for (const event of ['emptied', 'loadstart']) {
        this.video.addEventListener(event, () => {
          this.cancelFrame();
          this.canvas.hidden = true;
          this.lastTime = -1;
          this.onWaiting();
        }, { signal });
      }
      document.addEventListener('visibilitychange', refresh, { signal });
      this.canvas.addEventListener('webglcontextlost', () => {
        this.onError(new Error('图形上下文已丢失'));
      }, { signal });
      refresh();
    }

    update(force) {
      this.cancelFrame();
      if (this.events.signal.aborted || document.hidden) return;
      const v = this.video;
      if (!this.canRender()) {
        this.canvas.hidden = true;
        this.onWaiting();
        return;
      }
      try {
        if (v.readyState >= 2 && v.videoWidth && !v.seeking &&
            (force || this.videoFrames || this.lastTime !== v.currentTime)) {
          this.draw();
          this.lastTime = v.currentTime;
        }
      } catch (error) {
        this.onError(error);
        return;
      }
      if (v.paused || v.ended) return;
      const next = () => {
        this.frame = null;
        this.update(false);
      };
      this.frame = this.videoFrames ? v.requestVideoFrameCallback(next) : requestAnimationFrame(next);
    }

    cancelFrame() {
      if (this.frame === null) return;
      if (this.videoFrames) this.video.cancelVideoFrameCallback(this.frame);
      else cancelAnimationFrame(this.frame);
      this.frame = null;
    }

    initGL() {
      const gl = this.gl = this.canvas.getContext('webgl2', {
        alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: true,
      });
      if (!gl || !(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'))) {
        throw new Error('需要支持浮点颜色缓冲的 WebGL2');
      }
      this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
      this.framebuffer = gl.createFramebuffer();
      this.compilePasses();
    }

    compilePasses() {
      const gl = this.gl;
      const compile = (type, source) => {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
        const message = gl.getShaderInfoLog(shader);
        gl.deleteShader(shader);
        throw new Error('Anime4K 着色器编译失败：' + message);
      };
      const vertex = compile(gl.VERTEX_SHADER, ANIME4K_VERTEX);
      const makePass = (binds, body) => {
        const bindings = binds.map(name => `
uniform sampler2D ${name};
#define ${name}_pos position()
#define ${name}_size vec2(textureSize(${name}, 0))
#define ${name}_pt (1.0 / ${name}_size)
#define ${name}_tex(p) texture(${name}, p)
#define ${name}_texOff(o) texture(${name}, ${name}_pos + (o) * ${name}_pt)
`).join('');
        const fragment = compile(gl.FRAGMENT_SHADER, ANIME4K_FRAGMENT + bindings + body +
          '\nvoid main() { color = hook(); }');
        const program = gl.createProgram();
        this.programs.push(program);
        gl.attachShader(program, vertex);
        gl.attachShader(program, fragment);
        gl.linkProgram(program);
        gl.deleteShader(fragment);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
          throw new Error('Anime4K 着色器链接失败：' + gl.getProgramInfoLog(program));
        }
        gl.useProgram(program);
        binds.forEach((name, index) => gl.uniform1i(gl.getUniformLocation(program, name), index));
        return { program, flip: gl.getUniformLocation(program, 'flipY') };
      };
      const compileModel = model => model.split(/^\/\/!DESC .*$/m).slice(1).map(source => {
        const binds = Array.from(source.matchAll(/^\/\/!BIND (\w+)/gm), match => match[1]);
        return makePass(binds, source.replace(/^\/\/!.*$/gm, ''));
      });
      try {
        this.upscale = compileModel(ANIME4K_CNN);
        this.denoise = compileModel(ANIME4K_DENOISE);
        this.present = makePass(['MAIN'], 'vec4 hook() { return MAIN_tex(MAIN_pos); }');
      } finally {
        gl.deleteShader(vertex);
      }
    }

    allocateTexture(width, height, format, filter) {
      const gl = this.gl;
      const texture = gl.createTexture();
      this.textures.push(texture);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return texture;
    }

    configure(width, height) {
      const gl = this.gl;
      this.width = width;
      this.height = height;
      const portrait = width < height;
      const scale = Math.min((portrait ? 2160 : 3840) / width, (portrait ? 3840 : 2160) / height);
      this.canvas.width = Math.max(1, Math.round(width * scale));
      this.canvas.height = Math.max(1, Math.round(height * scale));
      const longest = Math.max(width, height);
      if (longest > this.maxTextureSize ||
          gl.drawingBufferWidth !== this.canvas.width || gl.drawingBufferHeight !== this.canvas.height) {
        throw new Error('图形设备不支持当前 4K 渲染尺寸');
      }
      for (const texture of this.textures) gl.deleteTexture(texture);
      this.textures = [];
      gl.activeTexture(gl.TEXTURE0);
      this.input = this.allocateTexture(width, height, gl.RGBA8, gl.LINEAR);
      this.passes = null;
      this.output = null;
      if (scale <= 1.2 || longest * 2 > this.maxTextureSize) return;
      this.passes = Math.min(width, height) <= 540 ? this.denoise : this.upscale;
      // 每个 x2 模型交替使用同一对有符号浮点纹理。
      this.features = [
        this.allocateTexture(width, height, gl.RGBA16F, gl.NEAREST),
        this.allocateTexture(width, height, gl.RGBA16F, gl.NEAREST),
      ];
      if (width * 2 !== this.canvas.width || height * 2 !== this.canvas.height) {
        this.output = this.allocateTexture(width * 2, height * 2, gl.RGBA8, gl.LINEAR);
      }
    }

    drawPass(pass, inputs, destination, width, height) {
      const gl = this.gl;
      // 纹理中的第 0 行对应视频顶部。只在最终显示时翻转 Y。
      gl.bindFramebuffer(gl.FRAMEBUFFER, destination ? this.framebuffer : null);
      if (destination) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, destination, 0);
      gl.viewport(0, 0, width, height);
      gl.useProgram(pass.program);
      gl.uniform1i(pass.flip, destination ? 0 : 1);
      inputs.forEach((texture, index) => {
        gl.activeTexture(gl.TEXTURE0 + index);
        gl.bindTexture(gl.TEXTURE_2D, texture);
      });
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    drawModel(width, height) {
      const last = this.passes.length - 1;
      let texture = this.input;
      for (let i = 0; i < last; i++) {
        const next = this.features[i % 2];
        this.drawPass(this.passes[i], [texture], next, width, height);
        texture = next;
      }
      this.drawPass(this.passes[last], [this.input, texture], this.output, width * 2, height * 2);
    }

    draw() {
      if (!this.gl) this.initGL();
      const gl = this.gl;
      const { videoWidth: width, videoHeight: height } = this.video;
      const resized = width !== this.width || height !== this.height;
      const firstFrame = this.canvas.hidden;
      if (resized) this.configure(width, height);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.input);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.video);

      if (this.passes) this.drawModel(width, height);
      const output = this.passes ? this.output : this.input;
      if (output) {
        this.drawPass(this.present, [output], null, this.canvas.width, this.canvas.height);
      }
      if (resized && gl.getError() !== gl.NO_ERROR) throw new Error('Anime4K 无法绘制当前视频');
      this.canvas.hidden = false;
      if (firstFrame || resized) {
        this.onFrame(width, height, this.canvas.width, this.canvas.height, !!this.passes);
      }
    }

    stop() {
      this.events.abort();
      this.cancelFrame();
      this.canvas.remove();
      const gl = this.gl;
      if (!gl) return;
      for (const texture of this.textures) gl.deleteTexture(texture);
      for (const program of this.programs) gl.deleteProgram(program);
      if (this.framebuffer) gl.deleteFramebuffer(this.framebuffer);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      this.gl = null;
    }
  }

  const quality4k = {
    root: null,
    button: null,
    renderer: null,
    startFrame: null,
    state: 'off',
    renderSummary: '',
    corsFailure: null,
    route: null,
    enabled: getSaved4k(),

    attach(root) {
      this.root = root;
      this.mediaEvents = new AbortController();
      const onReady = () => this.syncRenderer();
      for (const event of ['loadeddata', 'canplay']) {
        root.addEventListener(event, onReady, { capture: true, signal: this.mediaEvents.signal });
      }
      this.observer = new MutationObserver(() => this.syncRenderer());
      this.observer.observe(root, { childList: true, subtree: true });
      this.syncRoute();
      this.start();
    },

    syncRoute() {
      const path = location.pathname;
      const route = /^\/video\/[^/]+/i.exec(path)?.[0] || path;
      if (route === this.route) return;
      this.route = route;
      this.start();
    },

    toggle() {
      this.enabled = !this.enabled;
      let stored = true;
      try { GM_setValue(STORE_4K_KEY, this.enabled); }
      catch (error) {
        stored = false;
        log('4K 偏好写入失败', error);
      }
      if (this.enabled) this.start();
      else this.stop();
      if (!stored) layer.show('⚠ 4K 设置保存失败，本页设置已更新', false, 5000);
      else if (!this.enabled) layer.show('◈ 4K 已关闭');
    },

    placeAfter(sourceButton, anchor) {
      if (!this.button) {
        const button = this.button = document.createElement('button');
        button.type = 'button';
        button.className = 'vjs-control vjs-button iwsrc-4k-button';
        button.setAttribute('aria-label', '4K 实时渲染');
        const label = document.createElement('span');
        label.className = 'iwsrc-btn-label';
        label.textContent = '4K';
        button.appendChild(label);
        button.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          this.toggle();
        });
        this.updateButton();
      }
      const control = this.button;
      if (anchor) {
        if (sourceButton.nextElementSibling !== control || control.nextElementSibling !== anchor) {
          anchor.before(sourceButton, control);
        }
      } else if (sourceButton.nextElementSibling !== control) {
        sourceButton.after(control);
      }
    },

    updateButton() {
      const button = this.button;
      if (!button) return;
      const title = {
        off: '4K 实时渲染 · 点击开启',
        pending: '4K 正在准备',
        active: this.renderSummary,
        unavailable: '4K 已启用 · 当前视频暂无法渲染',
      }[this.state];
      button.dataset.state = this.state;
      button.setAttribute('aria-pressed', String(this.enabled));
      button.setAttribute('aria-busy', String(this.state === 'pending'));
      button.title = this.enabled ? title + ' · 点击关闭' : title;
    },

    start() {
      if (!this.enabled || !this.root || this.state === 'pending' || this.state === 'active') return;
      this.corsFailure = null;
      this.waitForFrame();
      // 先让准备提示有机会显示，再编译着色器和上传第一帧。
      this.startFrame = requestAnimationFrame(() => {
        this.startFrame = requestAnimationFrame(() => {
          this.startFrame = null;
          this.syncRenderer();
        });
      });
    },

    waitForFrame() {
      if (this.state === 'pending') return;
      this.state = 'pending';
      this.updateButton();
      layer.show('◈ 4K 正在准备…');
    },

    canRender(video) {
      // 选择反代后，等待过渡期间的原站视频退出。
      return ctrl.mode === 'official' || !isOfficialMediaUrl(video.currentSrc);
    },

    syncRenderer() {
      if (this.state === 'off' || this.startFrame !== null) return;
      const video = this.root?.querySelector('video') || null;
      if (this.state === 'unavailable') {
        const failure = this.corsFailure;
        if (failure && video && video.readyState >= 2 && this.canRender(video) &&
            (video !== failure.video || video.currentSrc !== failure.src ||
             video.crossOrigin !== failure.crossOrigin || video.srcObject !== failure.srcObject)) {
          this.start();
        }
        return;
      }
      if ((this.renderer?.video || null) === video) return;
      this.renderer?.stop();
      this.renderer = null;
      this.waitForFrame();
      if (!video) return;
      this.renderer = new Anime4KRenderer(video, {
        canRender: () => this.canRender(video),
        onWaiting: () => this.waitForFrame(),
        onFrame: (inputWidth, inputHeight, outputWidth, outputHeight, enhanced) => {
          this.state = 'active';
          const input = inputWidth + '×' + inputHeight;
          const output = outputWidth + '×' + outputHeight;
          this.renderSummary = enhanced
            ? '4K 已开启 · ' + input + ' → ' + output
            : '4K 原画 · ' + input;
          this.updateButton();
          layer.show('✓ ' + this.renderSummary);
        },
        onError: error => {
          this.stop('unavailable');
          let message = error.message;
          if (error.name === 'SecurityError') {
            this.corsFailure = { video, src: video.currentSrc, crossOrigin: video.crossOrigin, srcObject: video.srcObject };
            message = ctrl.mode === 'official'
              ? '官方视频不允许跨域读取，换线路后会自动重试'
              : '当前反代视频未允许跨域读取，继续播放原画';
          }
          layer.show('⚠ 4K 渲染失败：' + message, false, 6000);
          log('Anime4K 渲染失败', error);
        },
      });
      this.renderer.start();
    },

    stop(state = 'off') {
      if (this.startFrame !== null) cancelAnimationFrame(this.startFrame);
      this.startFrame = null;
      this.renderer?.stop();
      this.renderer = null;
      this.corsFailure = null;
      this.state = state;
      this.renderSummary = '';
      this.updateButton();
    },

    destroy() {
      this.mediaEvents?.abort();
      this.observer?.disconnect();
      this.stop();
      this.button?.remove();
      this.root = this.button = this.observer = this.mediaEvents = null;
    },
  };

  /* ============================== 播放器发现 / SPA 监听 ============================== */

  function findPlayer() {
    for (const element of document.querySelectorAll('.video-js')) {
      const player = element.player;
      if (player && typeof player.el === 'function' && typeof player.src === 'function') return player;
    }
    return null;
  }

  function tryBoot() {
    const player = findPlayer();
    if (!player) {
      if (ctrl.player) ctrl.detachPlayer();
      quality4k.syncRoute();
      return false;
    }
    if (ctrl.player !== player || ctrl.playerEl !== player.el()) {
      ctrl.detachPlayer();
      ctrl.boot(player);
      quality4k.attach(ctrl.playerEl);
      ui.inject();
      log('播放器已接管', player.currentSrc && player.currentSrc());
      return true;
    }
    quality4k.syncRoute();
    return ui.inject();
  }

  function startWatch() {
    const tick = () => {
      try { tryBoot(); }
      catch (error) { log('播放器初始化失败', error); }
    };

    document.addEventListener('click', event => {
      if (ui.btn && !ui.btn.contains(event.target)) ui.closeMenu();
    }, true);
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      ui.menu?.close(true);
    }, true);

    const observer = new MutationObserver(() => {
      if (!ui.btn || !ui.btn.isConnected || (ctrl.playerEl && !ctrl.playerEl.contains(ui.btn))) tick();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });

    let lastUrl = location.href;
    setInterval(() => {
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        setTimeout(tick, 450);
      }
    }, 500);
    setInterval(tick, 1500);
    tick();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startWatch, { once: true });
  } else {
    startWatch();
  }
})();

/*
 * background.js —— Service Worker，负责调度。
 *
 * 原图直下：不解码、不转码、不经 base64，直接把标签页的图片 URL 交给浏览器下载管理器。
 *
 * 流程：
 *   1. chrome.tabs.query 找出所有 pbs.twimg.com 的标签页
 *   2. 把 URL 归一化（可选强制 name=orig 拿原始分辨率），推导文件名
 *   3. 并发派发下载（最多 MAX_INFLIGHT 个在飞），派发成功立刻关掉该标签页
 *   4. 通过 downloads.onChanged 异步累计完成 / 失败，失败自动重试一次
 *   5. 全部落盘后收尾
 *
 * 相比旧版的串行转码流程：省掉了 fetch / 解码 / PNG 编码 / base64 三次内存拷贝 / 等写盘，
 * 吞吐量从「一张接一张」变成「多路并行、只受网速限制」。
 */

const MATCH = ['*://pbs.twimg.com/*'];

const MAX_INFLIGHT = 6;      // 同时在下载的数量
const MAX_RETRY = 1;         // 单个文件失败后重试次数
const SAVE_THROTTLE = 400;   // 状态落盘节流（ms）
const MAX_ERRORS = 20;

const IMG_EXT = /^(jpg|jpeg|png|webp|gif|avif)$/;

/* ---------------- 内存态 ---------------- */

// job 结构（同时是持久化到 storage.session 的内容）：
// {
//   running, stop, total, cursor, done, failed,
//   queue: [{ idx, url, filename, tabId, retry, status }],
//   retry: [同 queue 元素],
//   pending: [{ dlId, idx, retry }],
//   errors: [{ url, error }],
//   current, lastFile, closeTab, forceOrig
// }
let job = null;
let saveTimer = null;
let finishing = false;

/* ---------------- 状态持久化 ---------------- */

function persist() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (job) chrome.storage.session.set({ job }).catch(() => {});
  }, SAVE_THROTTLE);
}

function persistNow() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  return job ? chrome.storage.session.set({ job }).catch(() => {}) : Promise.resolve();
}

function paintBadge() {
  if (!job || !job.running) {
    chrome.action.setBadgeText({ text: '' });
    return;
  }
  chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
  chrome.action.setBadgeText({ text: `${job.done + job.failed}/${job.total}` });
}

/* ---------------- 保活心跳 ---------------- */
// MV3 的 Service Worker 空闲 30s 会被回收。批处理期间定时调一次轻量 API 重置计时器。
let heartbeat = null;

function startHeartbeat() {
  stopHeartbeat();
  heartbeat = setInterval(() => {
    try {
      chrome.runtime.getPlatformInfo(() => {});
    } catch (_) {}
  }, 15000);
}

function stopHeartbeat() {
  if (heartbeat) {
    clearInterval(heartbeat);
    heartbeat = null;
  }
}

/* ---------------- URL -> 文件名 ---------------- */

function fileInfoFromUrl(raw) {
  let id = 'twimg';
  let ext = '';
  try {
    const u = new URL(raw);
    const segs = u.pathname.split('/').filter(Boolean);
    let last = segs.length ? segs[segs.length - 1] : '';
    const dot = last.lastIndexOf('.');
    if (dot > 0) {
      ext = last.slice(dot + 1).toLowerCase();
      last = last.slice(0, dot);
    }
    if (last) id = last;
    // ?format=jpg 这种参数优先级最高，它就是服务端真正返回的格式
    const fmt = (u.searchParams.get('format') || '').toLowerCase();
    if (IMG_EXT.test(fmt)) ext = fmt;
  } catch (_) {}

  if (!IMG_EXT.test(ext)) ext = 'jpg';
  id = id.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 120) || 'twimg';
  return { id, ext, filename: `${id}.${ext}` };
}

// 强制拿原始分辨率：把 name 参数改成 orig
//
// 实测 pbs.twimg.com 的规则：name=orig 只在 format 等于「原始存储格式」时有效，
// 其余一律 404。例如原图是 JPEG 时：
//   ?format=jpg&name=orig   -> 200
//   ?format=png&name=orig   -> 404
//   ?format=webp&name=orig  -> 404
// 所以只在确定安全的情况下才改写，避免把本来能下载的 URL 改坏。
function toOrigUrl(raw, force) {
  if (!force) return raw;
  try {
    const u = new URL(raw);
    const name = (u.searchParams.get('name') || '').toLowerCase();
    if (name === 'orig') return raw; // 已经是原图，不动

    // 只处理推文配图。/profile_images/、/ext_tw_video_thumb/ 这些路径的
    // name=orig 行为没验证过，保持标签页里那个「已经能正常打开」的 URL 最安全。
    if (!/^\/media\//.test(u.pathname)) return raw;

    const fmt = (u.searchParams.get('format') || '').toLowerCase();
    if (fmt) {
      // 有 format 参数：只有 jpg/jpeg 才敢换成 orig
      if (fmt === 'jpg' || fmt === 'jpeg') {
        u.searchParams.set('name', 'orig');
        return u.toString();
      }
      return raw; // webp / png / avif 等：保持原样，否则 404
    }

    // 没有 format 参数：靠路径扩展名判断
    const last = u.pathname.split('/').filter(Boolean).pop() || '';
    if (/\.(jpe?g)$/i.test(last)) {
      u.searchParams.set('name', 'orig');
      return u.toString();
    }
    return raw;
  } catch (_) {
    return raw;
  }
}

/* ---------------- 下载 ---------------- */

function startDownload(url, filename) {
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      { url, filename, saveAs: false, conflictAction: 'uniquify' },
      (id) => {
        const err = chrome.runtime.lastError;
        if (err) return reject(new Error(err.message));
        if (typeof id !== 'number') return reject(new Error('下载未能启动'));
        resolve(id);
      }
    );
  });
}

async function closeTab(tabId) {
  if (tabId == null) return;
  try {
    await chrome.tabs.remove(tabId);
  } catch (_) {}
}

/* ---------------- 调度核心 ---------------- */

function pushError(url, error) {
  job.errors.push({ url, error: String(error || '未知错误') });
  if (job.errors.length > MAX_ERRORS) job.errors = job.errors.slice(-MAX_ERRORS);
}

// 失败重排：还有重试次数就塞回重试队列，否则计失败
function requeue(item, reason) {
  if ((item.retry || 0) < MAX_RETRY) {
    job.retry.push(Object.assign({}, item, { retry: (item.retry || 0) + 1, status: 'pending' }));
  } else {
    if (job.queue[item.idx]) job.queue[item.idx].status = 'failed';
    job.failed += 1;
    pushError(item.url, reason || '下载失败');
  }
}

async function dispatch(item) {
  // 先占一个在飞槽位，避免 pump 超发
  const slot = { dlId: null, idx: item.idx, retry: item.retry || 0 };
  job.pending.push(slot);

  try {
    const id = await startDownload(item.url, item.filename);
    slot.dlId = id;
    job.current = item.url;
    job.lastFile = item.filename;
    if (job.queue[item.idx]) job.queue[item.idx].status = 'running';
    persist();
    paintBadge();
    // 下载已经交给下载管理器，标签页可以立刻关掉
    if (job.closeTab) closeTab(item.tabId);
  } catch (e) {
    const i = job.pending.indexOf(slot);
    if (i >= 0) job.pending.splice(i, 1);
    requeue(item, String((e && e.message) || e));
    persist();
    paintBadge();
    pump();
  }
}

function pump() {
  if (!job || !job.running) return;

  // 停止时不再派发新任务，但已经在飞的下载要等它落盘
  if (!job.stop) {
    while (job.pending.length < MAX_INFLIGHT) {
      let item = null;
      if (job.retry.length) {
        item = job.retry.shift();
      } else if (job.cursor < job.queue.length) {
        item = job.queue[job.cursor];
        job.cursor += 1;
      } else {
        break;
      }
      dispatch(item);
    }
  }

  if (job.pending.length === 0 && (job.stop || (!job.retry.length && job.cursor >= job.queue.length))) {
    finish();
  }
}

async function finish() {
  if (finishing || !job || !job.running) return;
  finishing = true;
  job.stopped = !!job.stop;
  job.running = false;
  job.stop = false;
  job.current = '';
  await persistNow();
  paintBadge();
  stopHeartbeat();
  chrome.action.setBadgeText({ text: '' });
  finishing = false;
}

/* ---------------- 下载事件 ---------------- */

chrome.downloads.onChanged.addListener((delta) => {
  if (!job || !job.running || delta.id == null) return;
  const idx = job.pending.findIndex((p) => p.dlId === delta.id);
  if (idx < 0) return;
  const slot = job.pending[idx];
  const state = delta.state && delta.state.current;

  if (state === 'complete') {
    job.pending.splice(idx, 1);
    job.done += 1;
    if (job.queue[slot.idx]) job.queue[slot.idx].status = 'done';
    persist();
    paintBadge();
    pump();
  } else if (state === 'interrupted') {
    job.pending.splice(idx, 1);
    const item = job.queue[slot.idx] || { idx: slot.idx, url: '', filename: '', retry: slot.retry };
    requeue(Object.assign({}, item, { retry: slot.retry }), (delta.error && delta.error.current) || '下载中断');
    persist();
    paintBadge();
    pump();
  }
});

/* ---------------- 主流程 ---------------- */

async function collectTabs(onlyCurrentWindow) {
  const q = { url: MATCH };
  if (onlyCurrentWindow) q.currentWindow = true;
  const tabs = await chrome.tabs.query(q);
  return tabs.filter((t) => t.id != null && /^https?:\/\/pbs\.twimg\.com\//i.test(t.url || ''));
}

async function runBatch(opts) {
  if (job && job.running) return { started: false, reason: 'already-running' };

  const closeTabFlag = opts.closeTab !== false;
  const onlyCurrentWindow = !!opts.onlyCurrentWindow;
  const forceOrig = opts.forceOrig !== false;

  const tabs = await collectTabs(onlyCurrentWindow);
  if (!tabs.length) {
    job = {
      running: false, stop: false, total: 0, cursor: 0, done: 0, failed: 0,
      queue: [], retry: [], pending: [], errors: [], current: '', lastFile: '',
      closeTab: closeTabFlag, forceOrig,
    };
    await persistNow();
    return { started: false, reason: 'no-tabs' };
  }

  const queue = tabs.map((t, i) => {
    const url = toOrigUrl(t.url, forceOrig);
    return { idx: i, url, filename: fileInfoFromUrl(url).filename, tabId: t.id, retry: 0, status: 'pending' };
  });

  job = {
    running: true,
    stop: false,
    total: queue.length,
    cursor: 0,
    done: 0,
    failed: 0,
    queue,
    retry: [],
    pending: [],
    errors: [],
    current: '',
    lastFile: '',
    closeTab: closeTabFlag,
    forceOrig,
  };

  await persistNow();
  paintBadge();
  startHeartbeat();
  pump();
  return { started: true, total: queue.length };
}

/* ---------------- SW 重启后续跑 ---------------- */
// Service Worker 可能被回收。重启后从 storage.session 恢复队列，核对在飞的下载，继续跑。

async function resume() {
  try {
    const o = await chrome.storage.session.get('job');
    const j = o && o.job;
    if (!j) return;
    job = j;
    job.retry = job.retry || [];
    job.pending = job.pending || [];
    job.errors = job.errors || [];
    if (!job.running) return;

    // 核对上次在飞的下载：完成 / 中断 / 仍在下载 / 已失联
    const still = [];
    for (const slot of job.pending) {
      if (slot.dlId == null) continue; // 派发到一半就被回收，无法追踪，放弃该槽位
      try {
        const [d] = await chrome.downloads.search({ id: slot.dlId });
        if (!d) continue;
        if (d.state === 'complete') {
          job.done += 1;
          if (job.queue[slot.idx]) job.queue[slot.idx].status = 'done';
          continue;
        }
        if (d.state === 'interrupted') {
          const item = job.queue[slot.idx] || { idx: slot.idx, url: '', filename: '', retry: slot.retry };
          requeue(Object.assign({}, item, { retry: slot.retry }), '下载中断');
          continue;
        }
        still.push(slot);
      } catch (_) {
        still.push(slot);
      }
    }
    job.pending = still;

    await persistNow();
    paintBadge();
    startHeartbeat();
    pump();
  } catch (_) {}
}

// resume 的 promise：SW 冷启动时，消息处理必须先等它跑完，
// 否则可能在恢复旧队列的同时被新任务覆盖。
const ready = resume();

/* ---------------- 入口 ---------------- */

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      await ready;
      if (msg && msg.type === 'run') {
        sendResponse(await runBatch(msg.opts || {}));
      } else if (msg && msg.type === 'stop') {
        if (job && job.running) {
          job.stop = true;
          job.cursor = job.queue.length;
          job.retry = [];
          await persistNow();
          pump();
        }
        sendResponse({ ok: true });
      } else if (msg && msg.type === 'scan') {
        const tabs = await collectTabs(!!(msg.opts && msg.opts.onlyCurrentWindow));
        sendResponse({
          ok: true,
          tabs: tabs.map((t) => ({ id: t.id, url: t.url, file: fileInfoFromUrl(t.url).filename })),
          job,
        });
      } else {
        sendResponse({ ok: false, error: '未知指令' });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
  })();
  return true;
});

chrome.commands.onCommand.addListener((cmd) => {
  if (cmd === 'run-batch') {
    chrome.storage.sync.get({ closeTab: true, onlyCurrentWindow: false, forceOrig: true }, async (cfg) => {
      await ready;
      runBatch({
        closeTab: cfg.closeTab !== false,
        onlyCurrentWindow: !!cfg.onlyCurrentWindow,
        forceOrig: cfg.forceOrig !== false,
      });
    });
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.sync.get(['closeTab', 'onlyCurrentWindow', 'forceOrig'], (cfg) => {
    chrome.storage.sync.set({
      closeTab: cfg.closeTab !== false,
      onlyCurrentWindow: !!cfg.onlyCurrentWindow,
      forceOrig: cfg.forceOrig !== false,
    });
  });
});

const $ = (id) => document.getElementById(id);

const els = {
  count: $('count'),
  list: $('list'),
  closeTab: $('closeTab'),
  onlyCurrent: $('onlyCurrent'),
  forceOrig: $('forceOrig'),
  start: $('startBtn'),
  stop: $('stopBtn'),
  progress: $('progress'),
  barFill: $('barFill'),
  pText: $('pText'),
  result: $('result'),
};

const LIST_CAP = 200;

let lastScan = [];
let lastJob = null;
let listSig = '';
let prevRunning = false;

function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (r) => resolve(r || { ok: false, error: '无响应' }));
  });
}

function opts() {
  return {
    closeTab: els.closeTab.checked,
    onlyCurrentWindow: els.onlyCurrent.checked,
    forceOrig: els.forceOrig.checked,
  };
}

/* ---------------- 列表 ---------------- */

function buildItems(job) {
  // 只有在跑的时候才用 job 队列（任务结束后标签页已关闭，改看当前扫描结果）
  if (job && job.running && job.queue && job.queue.length) {
    return job.queue.map((q) => ({ file: q.filename, status: q.status || 'pending' }));
  }
  return lastScan.map((t) => ({ file: t.file, status: 'pending' }));
}

function renderList(job) {
  const items = buildItems(job);
  const sig = items.length + '|' + items.map((i) => i.status[0]).join('');
  if (sig === listSig) return;
  listSig = sig;

  const frag = document.createDocumentFragment();
  const shown = items.slice(0, LIST_CAP);
  shown.forEach((it) => {
    const li = document.createElement('li');
    if (it.status === 'done') li.className = 'ok';
    else if (it.status === 'failed') li.className = 'err';
    else if (it.status === 'running') li.className = 'run';
    li.textContent = it.file + (it.status === 'failed' ? '  ✕' : '');
    frag.appendChild(li);
  });
  if (items.length > shown.length) {
    const li = document.createElement('li');
    li.className = 'more';
    li.textContent = `… 还有 ${items.length - shown.length} 个未列出`;
    frag.appendChild(li);
  }
  els.list.replaceChildren(frag);
}

/* ---------------- 进度 ---------------- */

function renderState(job) {
  lastJob = job || null;
  const total = (job && job.total) || lastScan.length;
  const running = !!(job && job.running);
  const wasRunning = prevRunning;
  prevRunning = running;

  if (running) {
    els.progress.classList.remove('hidden');
    const fin = job.done + job.failed;
    const pct = total ? Math.round((fin / total) * 100) : 0;
    els.barFill.style.width = pct + '%';
    els.pText.textContent =
      `进行中 ${fin}/${total}　成功 ${job.done}　失败 ${job.failed}` +
      (job.lastFile ? `　最近：${job.lastFile}` : '');
    els.start.disabled = true;
    els.stop.disabled = false;
  } else {
    els.start.disabled = total === 0;
    els.stop.disabled = true;
    if (job && job.total) {
      els.progress.classList.remove('hidden');
      els.barFill.style.width = '100%';
      const skipped = Math.max(0, job.total - job.done - job.failed);
      els.pText.textContent =
        `已完成 ${job.done}/${job.total}　失败 ${job.failed}` + (skipped ? `　跳过 ${skipped}` : '');

      // 只在「跑完的那一刻」写一次结果，避免覆盖错误提示
      if (wasRunning) {
        els.result.classList.remove('hidden');
        els.result.classList.toggle('has-error', (job.failed || 0) > 0);
        els.result.textContent = job.stopped
          ? `已停止：成功 ${job.done}，失败 ${job.failed}，跳过 ${skipped}`
          : `完成：成功 ${job.done}，失败 ${job.failed}（共 ${job.total}）`;
      }
    }
  }

  renderList(job);
}

/* ---------------- 刷新 ---------------- */

async function refresh() {
  const r = await send({ type: 'scan', opts: opts() });
  if (!r.ok) {
    els.count.textContent = '检测失败：' + (r.error || '');
    return;
  }
  lastScan = r.tabs || [];
  const n = lastScan.length;
  const running = r.job && r.job.running;
  els.count.textContent = running
    ? `正在下载（剩余 ${Math.max(0, (r.job.total || 0) - r.job.done - r.job.failed)}）`
    : n
      ? `检测到 ${n} 个 twimg 图片标签页`
      : '没检测到 pbs.twimg.com 的图片标签页';
  els.count.className = 'count' + (n || running ? '' : ' empty');
  renderState(r.job);
}

/* ---------------- 交互 ---------------- */

els.start.addEventListener('click', async () => {
  els.result.classList.add('hidden');
  els.result.textContent = '';
  const r = await send({ type: 'run', opts: opts() });
  if (!r.started) {
    els.result.classList.remove('hidden');
    els.result.classList.add('has-error');
    els.result.textContent =
      r.reason === 'no-tabs' ? '没有可处理的图片标签页。' : '已有任务在运行。';
    return;
  }
  els.result.classList.remove('hidden');
  els.result.classList.remove('has-error');
  els.result.textContent = `已开始，共 ${r.total} 张，边下边关标签。`;
  await refresh();
});

els.stop.addEventListener('click', async () => {
  await send({ type: 'stop' });
  await refresh();
});

els.onlyCurrent.addEventListener('change', refresh);

[els.closeTab, els.onlyCurrent, els.forceOrig].forEach((el) => {
  el.addEventListener('change', () => {
    chrome.storage.sync.set({
      closeTab: els.closeTab.checked,
      onlyCurrentWindow: els.onlyCurrent.checked,
      forceOrig: els.forceOrig.checked,
    });
  });
});

chrome.storage.sync.get(
  { closeTab: true, onlyCurrentWindow: false, forceOrig: true },
  (cfg) => {
    els.closeTab.checked = cfg.closeTab !== false;
    els.onlyCurrent.checked = !!cfg.onlyCurrentWindow;
    els.forceOrig.checked = cfg.forceOrig !== false;
    refresh();
  }
);

// 运行期间持续刷新进度
setInterval(async () => {
  const o = await chrome.storage.session.get('job');
  const j = o && o.job;
  if (!j) return;
  renderState(j);
  if (j.running) {
    els.count.textContent = `正在下载（剩余 ${Math.max(0, (j.total || 0) - j.done - j.failed)}）`;
    els.count.className = 'count';
  }
}, 600);

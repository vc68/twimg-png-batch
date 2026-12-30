# twimg 原图批量下载（Chrome 扩展 · Manifest V3）

把 `pbs.twimg.com` 的图片标签页**多路并发直接下载原图**，不转码、不重新编码，下完自动关闭标签页。

- 下载的是服务器返回的原始文件（`name=orig` 时是原始分辨率），不经过 Canvas / base64 重新编码
- 最多 6 个并发下载（`MAX_INFLIGHT`），单个失败自动重试 1 次
- Service Worker 被回收后能从 `storage.session` 恢复队列继续跑
- 快捷键 `Alt+Shift+P`（可在 `chrome://extensions/shortcuts` 修改）

## 安装

- 直接下载安装包：<https://github.com/vc68/twimg-png-batch/releases/latest/download/twimg-png-batch.zip>
- 解压后打开 `chrome://extensions` → 开启「开发者模式」→「加载已解压的扩展程序」→ 选择解压出的目录（根目录要有 `manifest.json`）

## 使用

1. 先在 X / Twitter 里把要下载的图片点开成新标签页（地址是 `pbs.twimg.com/...` 的标签页）
2. 点工具栏图标，弹窗会列出所有命中的标签页
3. 按需勾选选项，点「开始下载」；或者直接按 `Alt+Shift+P`

弹窗选项：

| 选项 | 默认 | 说明 |
|---|---|---|
| 强制原始分辨率（`name=orig`） | 开 | 把 URL 的 `name` 改成 `orig`；`format=png/webp` 时改成 `orig` 会 404，所以只对 jpg/jpeg 或无 `format` 参数的 URL 生效 |
| 下载完成后关闭该标签页 | 开 | 下载任务**派发成功**即关闭对应标签页 |
| 只处理当前窗口 | 关 | 默认处理所有窗口里的 twimg 标签页 |

## 工作原理

`js/background.js`（Service Worker）负责调度：

1. `chrome.tabs.query` 找出所有 `pbs.twimg.com` 的标签页
2. `toOrigUrl()` 归一化 URL（可选强制 `name=orig`），推导文件名
3. 并发派发 `chrome.downloads.download`（最多 `MAX_INFLIGHT = 6` 个在飞），派发成功立刻关掉该标签页
4. 通过 `downloads.onChanged` 异步累计完成 / 失败，失败自动重试一次（`MAX_RETRY = 1`）
5. 全部落盘后收尾；状态节流写入 `chrome.storage.session`（`SAVE_THROTTLE = 400ms`），SW 重启时恢复队列

### 开发要点（踩过的坑）

- **MV3 Service Worker 空闲 30s 会被回收**：代码里用 15s 的 `chrome.runtime.getPlatformInfo()` 心跳（`heartbeat`）保活，并在 SW 启动时从 `storage.session` 恢复 job。
- **`name=orig` 的规则**：只有 `format` 等于原始存储格式时才有效。实测 `?format=jpg&name=orig` → 200，`?format=png&name=orig`、`?format=webp&name=orig` → 404。所以 `toOrigUrl()` 对 `format=png/webp` 的 URL 不动 `name`。
- **旧版是串行转码 PNG**（fetch → createImageBitmap → OffscreenCanvas → dataURL → downloads），2.0 改成原图直下，省掉三次内存拷贝，吞吐只受网速限制。旧版依赖的 `chrome.offscreen` 已不再需要。
- 图标 `icons/icon128.png` 由 `tools/make_icon.py` 用 zlib + struct 手写 PNG 生成（不依赖 Pillow）。

## 目录结构

```
manifest.json          扩展清单（版本号在这里）
js/background.js       Service Worker：任务调度、URL 归一化、下载与重试
js/popup.js            弹窗逻辑
layouts/popup.html     弹窗页面
css/popup.css          弹窗样式
icons/icon128.png      图标
tools/make_icon.py     图标生成脚本（开发用）
```

## 发布新版本

下载链接固定为 `https://github.com/vc68/twimg-png-batch/releases/latest/download/twimg-png-batch.zip`，发版时：

1. 改 `manifest.json` 的 `version`
2. 提交并推送到 `main`
3. 把仓库内容（根目录即 `manifest.json`）打成 zip，**文件名必须是 `twimg-png-batch.zip`**
4. `gh release create v<版本> twimg-png-batch.zip --repo vc68/twimg-png-batch --title "v<版本>" --notes "..."`

更详细的维护约定见 [AGENTS.md](AGENTS.md)。

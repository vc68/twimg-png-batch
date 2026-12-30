# AGENTS.md — 给 AI 维护者的说明

本仓库是一个 **Chrome / Chromium Manifest V3 浏览器扩展**，无构建步骤，源码即产物，直接用目录加载即可运行。

## 目录

- `manifest.json`：扩展清单，**版本号在这里**；权限、host_permissions、快捷键也在
- `js/background.js`：Service Worker（任务调度 / URL 归一化 / 下载 / 重试 / 状态恢复）
- `js/popup.js` + `layouts/popup.html` + `css/popup.css`：弹窗 UI
- `icons/icon128.png`、`tools/make_icon.py`：图标与生成脚本

## 本地加载 / 调试

1. 打开 `chrome://extensions`，开启「开发者模式」
2. 「加载已解压的扩展程序」选择仓库根目录
3. 改动后在扩展页点该扩展的「重新加载」；Service Worker 日志在扩展卡片上点「Service Worker」查看

## 发版流程（发布 zip 安装包）

下载链接固定为：

```
https://github.com/vc68/twimg-png-batch/releases/latest/download/twimg-png-batch.zip
```

所以发版时：

1. 修改 `manifest.json` 的 `version`
2. 提交并 push 到 `main`
3. 打包 zip：**根目录即 `manifest.json`**（排除 `.git/`、`.gitignore`），**文件名必须是 `twimg-png-batch.zip`**
4. 发布 Release：
   ```bash
   gh release create v<版本> twimg-png-batch.zip --repo vc68/twimg-png-batch --title "v<版本>" --notes "更新说明"
   ```
5. 验证 `https://github.com/vc68/twimg-png-batch/releases/latest/download/twimg-png-batch.zip` 能下载且解压后根目录有 `manifest.json`

## 约束与注意

- 不要改仓库名、zip 文件名、`latest/download` 链接格式，否则用户已有的下载链接会失效
- `name=orig` 只对 jpg/jpeg 或无 `format` 参数的 URL 有效，`format=png/webp` 改成 `orig` 会 404
- Service Worker 空闲 30s 会被回收：不要删掉 15s 心跳与 `storage.session` 恢复逻辑
- 改动后至少手动验证：弹窗能列出 twimg 标签页、开始下载后文件落盘、标签页自动关闭

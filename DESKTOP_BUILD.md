# 弹幕审核 — Mac / Windows 打包与分发指南

本项目已完整配置**离线单文件 HTML** 与 **Mac / Windows 桌面客户端（Electron）** 两套分发方式，审核人员无需安装 Node.js 或启动后端即可双击使用。

---

## 一、离线单文件版（Mac & Windows 通用，零安装）

在项目根目录执行：

```bash
npm install
npm run build:singlefile
```

生成产物：
- `dist-singlefile/弹幕审核-离线版.html`

**分发方式**：直接把这一个 `.html` 文件发给审核员，Mac 和 Windows 均只需**双击用 Chrome / Edge / Safari 打开**即可离线使用（支持导入弹幕、视频同步预览、审核、批注、Excel/ZIP 导出）。

---

## 二、Mac & Windows 原生桌面端（一键自动打包，推荐）

已内置 GitHub Actions 工作流 `.github/workflows/build-desktop.yml`，无需同时准备两台电脑：

1. 将项目推送到 GitHub 仓库。
2. 触发双端打包（任选其一）：
   - **手动触发**：在 GitHub 仓库进入 **Actions → Build Mac & Windows Desktop & Offline HTML → Run workflow**，等待约 3–5 分钟即可在 Artifacts 下载全部安装包。
   - **发布正式版**：推送版本号标签（例如 `git tag v1.0.0 && git push origin v1.0.0`），会自动创建 GitHub Release 并附带全部下载文件。

自动产出文件：
- **离线通用版**：`弹幕审核-离线版.html`
- **macOS（M 系列芯片）**：`弹幕审核-macOS-arm64.dmg`
- **macOS（Intel 芯片）**：`弹幕审核-macOS-x64.dmg`
- **Windows 绿色免安装版（推荐）**：`弹幕审核-Windows绿色免安装版.exe`（双击即开，无需安装）
- **Windows 安装版**：`弹幕审核-Windows安装版.exe`（可创建桌面快捷方式）

### 本地单独打包命令
- 在 Mac 上本地打包：`npm install && npm run desktop:mac`
- 在 Windows 上本地打包：`npm install && npm run desktop:win`
- 本地调试桌面窗口：`npm run desktop:dev`

---

## 三、未签名安装包首次打开说明（发给审核员参考）

- **Windows**：若出现蓝色 SmartScreen 提示，点击「更多信息」→「仍要运行」即可，之后不再提示。
- **macOS**：将软件拖入「应用程序」后，若提示“无法验证开发者”，**右键点击图标 → 选择「打开」→ 再次点「打开」**；若提示“已损坏”，在终端执行一次：
  ```bash
  xattr -cr /Applications/弹幕审核.app
  ```

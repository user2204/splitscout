# splitscout

[English](README.md) · [Русский](README.ru.md) · [中文](README.zh.md)

一款 Chrome 扩展，记录网站访问过的所有域名和 IP 地址，帮助你为 VPN 客户端或代理生成精确的**分流（split tunneling）列表**，在绕过封锁的同时不破坏网站功能，也不被网站察觉。

现代网站会从数十个主机加载资源：CDN、API、统计分析、支付和风控服务。如果只有一部分流量走隧道，网站可能出错，或发现访问来源不一致。splitscout 会在你正常浏览几分钟后，给出完整的访问清单。

## 工作原理

1. 在标签页中打开目标网站，点击扩展弹窗中的 **Start**。
2. 像平时一样使用网站一两分钟：登录、打开页面、触发需要的功能。
3. 点击 **Stop**，然后导出列表。

扩展只做观察：不拦截、不修改任何请求，也不向外发送任何数据，所有数据都留在浏览器中。

## 功能

- 记录标签页的请求，包括 iframe、XHR/fetch、WebSocket 和 service worker。
- 自动跟随由被记录标签页打开的新标签页（链接、`window.open`）。可选的 **Capture all tabs** 复选框用于记录所有标签页。
- 按主域名分组的表格：请求数、IP、资源类型、协议、第一方 / 第三方。
- 录制期间工具栏图标会脉动，并显示已捕获的唯一主域名数量。
- **Ignored domains** 标签页：隐藏干扰项（例如 `local.adguard.org`）。规则对该域名及其所有子域名生效。每一行的 **I** 按钮可一键添加。
- 每行的 **C** 按钮复制主机名（分组行复制主域名）。
- 页面使用 WebRTC 时给出警告（UDP 流量扩展无法看到）。
- 导出（复制或下载）：域名、IP、域名后缀、JSON、CSV、sing-box rule-set。

## 安装

从源码安装：

1. 打开 `chrome://extensions`，启用**开发者模式**。
2. 点击**加载已解压的扩展程序**，选择本文件夹（或构建后的 `dist/splitscout-<version>/`）。

构建生产包（`dist/` 中生成压缩后的目录和 zip；需要 `bash`、`zip`、`node`/`npx`）：

```
./build.sh
```

## 提示

- **请在未开启 VPN 或代理时录制**（或使用直连）。通过代理时，显示的 IP 是代理的 IP，而不是真实服务器的 IP。域名在任何情况下都是准确的。
- 配置隧道规则时，优先使用**域名后缀**而不是 IP，因为 CDN 的 IP 经常变化。
- WebRTC（STUN/TURN）流量走 UDP，扩展无法看到。如果出现警告，请单独处理这部分流量，否则可能泄露你的真实 IP。
- 请重复你实际使用时会做的操作。列表中只包含录制期间发出过请求的主机。

## 权限

`webRequest`、`tabs`、`storage` 以及对所有 URL 的访问，仅用于观察被录制标签页的请求。

## 项目结构

`manifest.json`、`background.js`（录制）、`popup.*`（界面）、`export.js`（导出）、`content_main.js` + `content_bridge.js`（WebRTC 检测）、`icons/`、`build.sh`。

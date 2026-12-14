# 片流

免费的 Chrome / Edge 视频下载侧栏。媒体识别、HLS 合并和保存都在本机完成，安装和使用无需注册账号。

## 安装

1. 在 Chrome 打开 `chrome://extensions`，或在 Edge 打开 `edge://extensions`。
2. 打开「开发者模式」，选择「加载已解压的扩展程序」。
3. 选择仓库里的 `extension` 目录。如果拿到的是 ZIP，先解压，再选择包含 `manifest.json` 的 `extension` 目录。
4. 在浏览器的「扩展程序」菜单里固定「片流」。打开有视频的普通网页，点击工具栏里的「片流」图标。

Chrome 需要 116 或更新版本。Edge 需要支持扩展侧栏 API 的桌面版本。下载文件进入浏览器设置中的下载位置。

从旧版更新时，在扩展管理页给「片流」点「重新加载」，然后刷新已打开的 X 页面。X 识别使用 `x.com`、`twitter.com` 和 `video.twimg.com` 的站点权限，无需开启全站增强检测。

## 使用

- 点「重新扫描」读取当前页的播放器和已加载的常见视频地址。
- 如果视频由第三方 CDN 加载，打开「增强检测」，再播放视频或刷新网页。浏览器会询问 HTTP 和 HTTPS 站点的访问权限。HLS 下载使用同一授权读取清单和分片，可随时在侧栏关闭。
- 找到视频后点「下载」。HLS 默认为最高可用清晰度，也可以指定优先分辨率。没有更低或相同的档位时，使用最接近的最低档。
- 在「下载任务」看进度、取消下载，或在完成后定位文件。关掉侧栏后后台下载可继续，浏览器需要保持运行。

## 支持范围

| 类型 | 行为 |
| --- | --- |
| MP4、WebM 等 HTTP(S) 直链 | 交给浏览器下载。站点登录、链接有效期和服务端来源检查会影响成功率。 |
| 无加密 HLS 点播 | 支持常见单路 MPEG-TS（H.264 视频和 AAC 音频）、fMP4 字节范围，以及 X 常见的分轨 fMP4（H.264 视频与 AAC 音频）。输出为 MP4。 |
| 无加密 DASH 点播（MPD） | 支持常见单周期 MP4 点播清单的 SegmentTemplate、SegmentList 和 SegmentBase，按清晰度选择并合并音画。 |
| 哔哩哔哩 | 从当前播放页读取可用清晰度和音轨，无需页面提供单独的 MPD 地址。下载使用播放器已提供的分轨资源和备用 CDN。 |
| 直播、DRM、加密 HLS、分轨 MPEG-TS | 尝试下载时会提示当前限制。 |
| `blob:` 播放器 | 识别依赖播放器实际请求的可见媒体清单和文件。 |

媒体候选保留在当前浏览器会话里。增强检测开启时，片流可提前记录活动标签页的播放清单。关闭增强检测会清除额外授权产生的候选。HLS 和 DASH 先写入扩展本地临时文件，浏览器完成保存后清理。扩展本身没有遥测或媒体上传。

## 开发和发布

- 运行 `python3 scripts/package.py`，在 `dist/` 生成侧载和 Chrome Web Store 上传包。上传包的 `manifest.json` 位于 ZIP 根目录。
- 浏览器测试、依赖和实测结果见 [验证说明](verification/README.md)。FFmpeg 只用于生成和检查测试样本。安装后的扩展不需要 FFmpeg。
- [隐私政策](PRIVACY.md)说明了扩展处理的数据、处理方式及如何控制站点权限。

## 许可证

片流原创代码使用 [MIT License](LICENSE)。本地打包的第三方库保留各自许可证。

- [mux.js](https://github.com/videojs/mux.js) 用于 MPEG-TS 封装，适用 [Apache License 2.0](extension/hls/vendor/mux.js.LICENSE)。
- [Mediabunny 1.66.7](https://github.com/Vanilagy/mediabunny/tree/58f25e184a75d9a83406c5d2e5c20d385aee325f) 用于分轨 fMP4 封装，适用 [MPL 2.0](extension/hls/vendor/mediabunny.LICENSE)。

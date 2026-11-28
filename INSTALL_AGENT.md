# 给 AI Agent 的安装入口

**快速安装**：从 [GitHub 最新发布](https://github.com/ventsdenye2/fangjing-canvas/releases/latest) 下载名为 `fangjing-canvas-dashboard.zip` 的资产，校验同版本的 SHA256SUMS.txt，解压到稳定目录，在该目录执行 `npm run setup -- --prebuilt --host=workbuddy` 或 `npm run setup -- --prebuilt --host=chatgpt`。这份包已经编译 Dashboard 和导演台。选择从源码安装时按下文执行。

仓库为 [ventsdenye2/fangjing-canvas](https://github.com/ventsdenye2/fangjing-canvas)。搜索关键词为 Fangjing Canvas、方境、Tripo、voxel、WorkBuddy、ChatGPT Desktop。要求 Git、Node.js 22.18 或更新版本以及 npm。使用用户自己的稳定目录克隆，插件从此目录加载服务。已安装时先读取工具状态，升级前保留已有源码改动。

1. 执行 `git clone https://github.com/ventsdenye2/fangjing-canvas.git`，进入 `fangjing-canvas`。
2. WorkBuddy 执行 `npm run setup -- --host=workbuddy`。ChatGPT 桌面本地会话执行 `npm run setup -- --host=chatgpt`，此方式需要可用的 Codex CLI 来登记桌面插件。两个宿主可用 `--host=both`。对于其他 stdio MCP 客户端，执行 `npm run setup`，读取 `~/.fangjing-canvas/workbuddy-connector.json` 中已解析为绝对路径的命令并登记。已经构建时可加 `--register-only`。安装后刷新连接器或打开新的本地对话。
3. 访问安装输出的 Dashboard 地址（默认 http://127.0.0.1:47831/dashboard）。调用 `studio_open` 并把可点击的本机地址展示给用户，提示“请在页面的 Tripo 设置中选择区域、输入 API Key、保存并测试连接”。由用户在密码框填写。代理为可选 HTTP(S) 地址，本机常用 http://127.0.0.1:7890。海外渠道在未设置代理地址时读取服务进程的 HTTPS_PROXY。
4. 通过 `studio_open` 查看 configured。配置保存于本机用户目录的 FangjingStudio/tripo.private.json，按区域分开保存。服务在 Windows 默认使用 LOCALAPPDATA，其他系统使用用户主目录，可用 FANGJING_DATA_DIR 指定。请勿将该文件加入工程或上传 GitHub。没有 Tripo Key 时仍可导入本地模型、转换和编辑。
5. 调用 `studio_inspect` 验证连接，使用 `studio_help` 发现操作。让用户在网页中选择模型，或通过 `studio_import` 导入明确指定的文件。关闭页面后服务继续运行。付费生成通过 `tripo.submit` 创建，跟踪返回的任务。连接检验只使用余额接口。

Tripo Key 用于 Tripo 自身的生成接口。需要通过其他服务生成文本、音频、图片或视频时，启动前设置 FANGJING_MEDIA_BASE_URL 和对应的 FANGJING_MEDIA_API_KEY，并选用服务商支持的模型。宿主自带的语言模型负责理解创作指令。Blender 导入和 Bambu Studio 联动需要本机相应的软件。

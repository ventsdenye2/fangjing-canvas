# 方境画布 Agent 安装与更新指南

先检查 Node.js（22.18 或更新版本）和 npm。根据用户的请求选择下面的流程。正式版本和下载文件以[本仓库的最新 Release](https://github.com/ventsdenye2/fangjing-canvas/releases/latest) 为准。

## 首次安装

1. 下载同一 Release 下的 `fangjing-canvas-dashboard.zip` 和 `SHA256SUMS.txt`。核对 ZIP 的 SHA-256 后，解压到用户可长期保留的目录，进入含 `package.json` 和 `VERSION` 的根目录。
2. 在该目录执行下表中当前宿主对应的命令。ChatGPT 桌面的本地会话需要可用的 Codex CLI。用户明确要同时配置 WorkBuddy 和 ChatGPT 时，可用 `--host=both`。

   | 当前宿主 | 预构建包安装命令 |
   | --- | --- |
   | WorkBuddy | `npm run setup -- --prebuilt --host=workbuddy` |
   | ChatGPT 桌面 / Codex 本地插件 | `npm run setup -- --prebuilt --host=chatgpt` |
   | 其他 stdio MCP 客户端 | `npm run setup -- --prebuilt`，再把生成的 `workbuddy-connector.json` 中的 `fangjing-canvas` 条目登记到当前客户端 |

   如需从源码安装，使用 Git 克隆本仓库并检出目标 Release 标签，在仓库根目录执行同一条命令，去掉 `--prebuilt`，脚本会构建前端。
3. 完成下方的连接验证。

## 更新已有安装

1. 从 `~/.fangjing-canvas/install.json` 的 `root` 找到安装目录，读取其中的 `VERSION`。若设置了 `FANGJING_INSTALL_HOME`，到该目录查找 `install.json` 和 `workbuddy-connector.json`。若缺少安装记录，从当前宿主已登记的方境 MCP 命令定位。核对目标 Release 的标签；已是该版时，直接验证连接。
2. 沿用现有宿主、`FANGJING_DATA_DIR`、`FANGJING_PORT` 和安装环境。预构建安装按首次安装第 1 步校验新包，解压到并列的版本目录，保留旧目录。源码安装先检查 `git status`，获取目标 Release 标签后可用独立 Git worktree 检出该标签，保留用户工作区和本地提交。
3. 先让用户保存正在编辑的内容，确认生成、转换任务已结束。如果原服务仍在运行，按原安装路径和监听端口定位该方境服务，只停止这个实例。在新版目录按上表重新执行对应宿主的安装命令，源码安装去掉 `--prebuilt`。安装器会复用同一端口上已启动的方境服务，因此切换服务是更新的一部分。
4. 刷新宿主连接器或打开新的本地会话，再验证原工程和画布可以读取。报告更新前后的版本。若切换失败，可在保留的旧目录按原方式重新登记并启动服务。

## 验证连接

刷新连接器后调用 `studio_open`，把返回的本机 Dashboard 地址发给用户。调用 `studio_inspect` 读取工程名和画布，核对安装目录的 `VERSION`。更新后沿用用户原本的本机地址，以便继续访问该地址下的浏览器数据。

如需 Tripo 且 `studio_open` 返回的 `tripo.configured` 为 `false`，请用户在 Dashboard 的 Tripo 设置里选择区域、填写 API Key 并测试连接。用户在本机密码框输入密钥；仅导入、转换或编辑本地模型时可跳过。配置保存在方境数据目录的 `tripo.private.json`，按区域分别保存。需要代理时可在设置中填写 HTTP(S) 地址，海外渠道也支持服务进程的 `HTTPS_PROXY`。

连接后使用 `studio_help` 查看可用操作。用户可在网页中选择模型，也可让 Agent 通过 `studio_import` 导入指定文件。关闭页面后服务继续运行。付费生成通过 `tripo.submit` 创建并跟踪任务。设置里的连接测试只查询余额。

Tripo Key 用于 Tripo 自身的生成接口。需要通过其他服务生成文本、音频、图片或视频时，启动前设置 FANGJING_MEDIA_BASE_URL 和对应的 FANGJING_MEDIA_API_KEY，并选用服务商支持的模型。宿主自带的语言模型负责理解创作指令。Blender 导入和 Bambu Studio 联动需要本机相应的软件。

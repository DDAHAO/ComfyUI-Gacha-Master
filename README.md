# ComfyUI 抽卡大师 · Gacha Master

ComfyUI 侧栏插件。用已有的图生图工作流为每张原图批量生成候选，逐组对照挑图，再集中导出入选结果。

**V1.0 已通过维护者正式验收，可投入使用。**

[安装](#安装) · [快速上手](#使用) · [示例工作流](examples/README.md) · [更新与卸载](#更新与卸载) · [常见问题](#常见问题)

## 主要功能

- 上传原图或从已配置的目录导入，**为每张图批量生成候选**。任务支持安全暂停和续跑，追加抽卡可优先执行或排到末尾。
- 用并排或滑动对比**逐组筛选候选**，每组可保留多张或跳过。重启后可从上次位置继续，追加抽卡可单独查看新增结果。
- **批量导出入选图**，可直接取当前勾选的可用结果，也可逐组确认后正式导出。两种方式均可平铺或按原图分组，复制失败后可继续。
- **预览并清理未入选结果**，已入选和被导出引用的图片受保护。删除整个项目需输入项目名确认，已导出的成品会保留。

![连续筛选界面，左侧为灯塔原图，右侧为暖色候选，下方可切换候选和确认入选](docs/screenshots/review.png)

*界面截图使用演示素材。*

<details>
<summary>查看任务列表和正式导出界面</summary>

![任务列表显示抽卡进度、入选数量和删除入口](docs/screenshots/jobs.png)

![正式导出界面展示按原图分组与两组图片的审核状态](docs/screenshots/export.png)

</details>

## 安装

### 环境要求

- 已能运行图生图工作流的本地 ComfyUI。
- ComfyUI 的 Python 版本为 3.10 或更高，环境中已有 Pillow 和 aiohttp。
- 已安装 Git。

### 通过 Git 安装

先停止 ComfyUI，将示例中的路径替换为它实际使用的 `custom_nodes` 目录，再执行 Git 克隆。

```powershell
git -C "D:\ComfyUI\custom_nodes" clone https://github.com/DDAHAO/ComfyUI-Gacha-Master.git
```

Windows 便携版的目录通常为 `ComfyUI_windows_portable\ComfyUI\custom_nodes`。安装后重启 ComfyUI、刷新浏览器，在侧栏打开 **「抽卡大师」**。启动日志中可用 `Gacha Master routes registered` 确认后端已加载。

已有复制版或目录链接时，先将旧插件目录移出 `custom_nodes` 备份，避免加载两份。插件沿用 ComfyUI 自带的运行依赖，`requirements.txt` 提供依赖说明。

## 使用

1. 在 ComfyUI 画布上先跑通图生图工作流。准备一个标准 `LoadImage` 和一个最终 `SaveImage`，采样器的 `seed` 或 `noise_seed` 使用直接数值。
2. 在侧栏点击 **「新建任务」**，捕获当前画布并绑定输入和输出节点，再添加原图、设置抽卡次数并创建。第一次可用一张原图、每图一次跑通流程。
3. 在任务详情点击 **「开始 / 继续」** 执行。需要暂停时可点「安全暂停」，让正在执行的抽卡完成并核验后再停。
4. 打开 **「连续筛选」**，给想保留的候选加星标，再点「保留并下一张」或「跳过并下一张」。重启后可点「继续筛选」。追加抽卡后可从「有新增」进入，查看新增候选并决定是否调整原有选择。
5. 打开 **「导出」**，用临时导出复制当前入选图，或用正式导出逐组审核。输出结构可选平铺或按原图分组。

筛选时可用方向键切换候选，用空格切换入选。需要检查细节时，可从预览上方打开原尺寸图片。

仓库提供示例原图和工作流。运行前将占位模型名换成本机兼容的模型。[示例工作流](examples/README.md)

## 更新与卸载

更新前结束当前操作、停止 ComfyUI 并备份数据。Git 安装可在 PowerShell 中执行以下命令。

```powershell
git -C "D:\ComfyUI\custom_nodes\ComfyUI-Gacha-Master" pull --ff-only
```

更新完成后重启 ComfyUI 并刷新浏览器。复制安装可使用安装器的 `--mode copy --update` 参数。卸载时停止 ComfyUI，将插件目录从 `custom_nodes` 移出即可。[运行与维护](docs/OPERATIONS.md)

当前数据库 schema 为 v6。升级既有数据库时，迁移前的 SQLite 副本保存在数据库旁，文件名以 `pre-schema-` 开头。回退时使用与旧代码匹配的数据库备份和同一时间点的结果文件。

## 数据与备份

任务数据、结果和导出位于 ComfyUI 的用户目录和输出目录，独立于插件代码。

| 内容 | 默认位置 |
| --- | --- |
| 配置、数据库、原图快照、收据、清理日志与备份 | `<COMFY_USER>/gacha_master/` |
| 候选图和任务清单 | `<COMFY_OUTPUT>/gacha_master/Jobs/` |
| 导出的入选图 | `<COMFY_OUTPUT>/gacha_master/Exports/` |

备份任务时同时保存用户数据和结果目录。引用模式的原图、自定义位置的导出文件也应纳入备份。存储清理和删除项目都会永久移除相应文件，可先查看界面列出的范围。

## 兼容范围与当前限制

- 面向本地单用户使用。仓库记录的 ComfyUI 实测环境为 Windows + ComfyUI 0.45.0。其他版本或节点组合可先用小任务确认。
- 每个任务绑定画布顶层的一个标准 `LoadImage` 和一个最终 `SaveImage`。原图支持静态 PNG、JPEG 和 WebP。额外保存节点仍按原工作流执行。
- 定向取消默认关闭，需要在目标实例验证后显式开启。执行结果未知时，侧栏会引导人工核验。

[已知问题](docs/KNOWN-ISSUES.md) · [公开版本说明](docs/PUBLICATION.md)

## 常见问题

- **侧栏里找不到抽卡大师？** 确认插件装进了运行实例的 `custom_nodes`，目录下直接可见 `__init__.py`。查看启动日志是否出现 `IMPORT FAILED`，然后刷新浏览器。
- **工作流预检失败？** 先在原生 ComfyUI 跑通，检查模型、节点及输入和保存节点的绑定，确认种子是直接数值。
- **重启后提示需要核验？** 在恢复面板核对未确定的执行，再显式继续任务。「继续筛选」可单独恢复挑图位置。

反馈问题时，请附上 ComfyUI 和 Python 版本、插件提交号、复现步骤和脱敏日志。Git 安装可用 `git rev-parse --short HEAD` 查看提交号。[GitHub Issues](https://github.com/DDAHAO/ComfyUI-Gacha-Master/issues)

## 开发与验证

安装 Node.js 后，可在仓库根目录使用单独的 Python 环境运行回归测试。

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install "Pillow>=10.1.0" "aiohttp>=3.11.8"
.\.venv\Scripts\python.exe tools/run_regression.py --output-dir test-artifacts/regression
```

[API](docs/API.md) · [架构](docs/ARCHITECTURE.md) · [测试报告](docs/TEST-REPORT.md) · [更新记录](CHANGELOG.md)

## 授权与第三方说明

具体使用授权请联系仓库维护者。第三方组件与素材来源详见授权说明。[LICENSE-NOTICE.md](LICENSE-NOTICE.md)

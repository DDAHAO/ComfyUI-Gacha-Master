<p align="center">
  <img src="docs/screenshots/logo.png" width="72" alt="抽卡大师 Logo">
</p>

<h1 align="center">ComfyUI 抽卡大师 · Gacha Master</h1>

<p align="center">
  <b>把已有的 ComfyUI 图生图工作流，变成批量抽卡工具</b><br>
  多图排队 · 逐组对照 · 断点续筛 · 集中导出
</p>

<p align="center">
  <img src="https://img.shields.io/badge/V1.0-已通过正式验收-2ea44f" alt="V1.0 已通过正式验收">
  <img src="https://img.shields.io/badge/ComfyUI-0.45.0%20实测-3b82f6" alt="ComfyUI 0.45.0">
  <img src="https://img.shields.io/badge/Python-3.10%2B-3776ab" alt="Python 3.10+">
  <img src="https://img.shields.io/badge/platform-Windows-0078d4" alt="Windows">
  <img src="https://img.shields.io/badge/license-联系维护者-lightgrey" alt="授权请联系维护者">
</p>

<p align="center">
  <a href="#30-秒了解">30 秒了解</a> ·
  <a href="#功能一览">功能</a> ·
  <a href="#界面导览">界面</a> ·
  <a href="#安装">安装</a> ·
  <a href="#使用">使用</a> ·
  <a href="#更新与卸载">更新</a> ·
  <a href="#数据与备份">数据</a> ·
  <a href="#常见问题">FAQ</a>
</p>

---

## 30 秒了解

ComfyUI 侧栏插件：用你已经跑通的图生图工作流，为每张原图批量生成候选，逐组对照挑图，再集中导出入选结果。

- **批量生成、可暂停续跑**：多张原图导入，每张生成多个候选；安全暂停让在途抽卡完成并核验后再停，追加抽卡可优先执行或排到末尾。
- **逐组对照筛选**：并排或滑动对比，同组可保留多张或跳过；筛选位置保存在服务端，重启后从上次位置继续，追加结果可从“有新增”进入复筛。
- **集中导出**：临时导出当前勾选，或逐组正式审核后导出；平铺或按原图分组，复制失败可继续。
- **清理与项目管理**：预览并清理未入选结果（入选图与导出引用受保护）；删除整个项目需输入项目名确认，已导出成品保留。

<p align="center">
  <a href="docs/screenshots/review.png"><img src="docs/screenshots/review.png" width="860" alt="连续筛选界面：左侧海边灯塔原图，右侧暖色候选，下方切换候选并确认入选"></a>
</p>

<p align="center"><sub>连续筛选 · 原图与候选并排对照，同组可多选，进度由服务器保存</sub></p>

## 工作流程

```mermaid
flowchart LR
    A["原图<br/>上传或受控目录"] --> B["新建任务<br/>捕获工作流 + 绑定节点"]
    B --> C["计划与调度<br/>每张次数 · 种子分配"]
    C --> D["ComfyUI 执行<br/>落盘 + 清单核验"]
    D --> E["连续筛选<br/>并排 / 滑动对照 · 入选"]
    E --> F["导出<br/>临时或正式 · 平铺或分组"]
    E --> G["存储清理<br/>删除未入选结果"]
    H["删除项目<br/>名称确认 · 保留导出成品"] -. "独立的数据管理操作" .-> G
```

## 功能一览

| 模块 | 能力 |
| --- | --- |
| 批量抽卡 | 上传或从已配置目录导入原图；每张设置候选数；安全暂停与续跑；追加抽卡支持优先执行 / 排到末尾 |
| 连续筛选 | 并排 / 滑动对比；同组多选或跳过；方向键与空格快捷操作；预览上方可打开原尺寸图片 |
| 断点续筛 | 筛选位置与入选记录保存在服务端；重启后从“继续筛选”恢复；追加抽卡可按“有新增”查看并决定是否调整原选择 |
| 结果导出 | 临时导出当前入选，或正式导出逐组审核；平铺 / 按原图分组；只复制冻结成员，失败后可继续复制 |
| 存储清理 | 先预览候选、入选保护与导出引用保护，再明确确认；可单独清理可重建的缩略图缓存 |
| 项目管理 | 删除整个项目需输入项目名确认；已导出的成品会保留 |
| 数据安全 | 原图快照或只读引用；数据库迁移前自动留存 `pre-schema-` 副本；数据、结果与代码目录分离 |

## 界面导览

<table>
  <tr>
    <td width="50%">
      <a href="docs/screenshots/jobs.png"><img src="docs/screenshots/jobs.png" alt="任务列表：抽卡进度、入选数量与删除项目入口"></a>
      <p align="center"><sub><b>任务列表</b> · 进度、状态、入选统计与删除入口</sub></p>
    </td>
    <td width="50%">
      <a href="docs/screenshots/export.png"><img src="docs/screenshots/export.png" alt="正式导出界面：按原图分组与逐组审核状态"></a>
      <p align="center"><sub><b>正式导出</b> · 按原图分组，逐组确认入选或跳过</sub></p>
    </td>
  </tr>
</table>

更多操作细节见[使用流程](#使用)与[示例工作流](examples/README.md)。

## 安装

### 环境要求

- 已能运行图生图工作流的本地 ComfyUI，实测环境为 Windows + ComfyUI 0.45.0。
- ComfyUI 的 Python 为 3.10 或更高，环境中已有 Pillow 和 aiohttp。
- 已安装 Git。

### 通过 Git 安装

先停止 ComfyUI，将路径替换为它实际使用的 `custom_nodes` 目录：

```powershell
git -C "D:\ComfyUI\custom_nodes" clone https://github.com/DDAHAO/ComfyUI-Gacha-Master.git
```

Windows 便携版目录通常为 `ComfyUI_windows_portable\ComfyUI\custom_nodes`。重启 ComfyUI、刷新浏览器，在侧栏打开 **「抽卡大师」**；启动日志出现 `Gacha Master routes registered` 即后端已加载。

已有复制版或目录链接时，先把旧插件目录移出 `custom_nodes` 备份，避免加载两份。运行依赖沿用 ComfyUI 自带环境，[requirements.txt](requirements.txt) 仅提供依赖说明。

也可用安装器连接开发目录或复制安装：

```powershell
python tools/install_plugin.py --comfy-root "D:\ComfyUI"             # 目录链接
python tools/install_plugin.py --comfy-root "D:\ComfyUI" --mode copy # 复制安装
```

## 使用

1. 在 ComfyUI 画布上先跑通图生图工作流：准备一个标准 `LoadImage` 和一个最终 `SaveImage`，采样器的 `seed` 或 `noise_seed` 使用直接数值。
2. 侧栏点击 **「新建任务」**，捕获当前画布并绑定输入 / 输出节点，再添加原图、设置抽卡次数并创建。第一次建议用一张原图、每图一次跑通流程。
3. 在任务详情点击 **「开始 / 继续」** 执行；需要暂停时用「安全暂停」，让正在执行的抽卡完成并核验后再停。
4. 打开 **「连续筛选」**，给想保留的候选加星标，再点「保留并下一张」或「跳过并下一张」。重启后可点「继续筛选」；追加抽卡后可从「有新增」进入，查看新增候选并决定是否调整原有选择。
5. 打开 **「导出」**：临时导出复制当前入选图，或正式导出逐组审核；输出结构可选平铺或按原图分组。

筛选时可用方向键切换候选、空格切换入选；需要检查细节时，从预览上方打开原尺寸图片。仓库提供[示例原图与工作流](examples/README.md)，运行前把占位模型名换成本机兼容模型。

## 更新与卸载

更新前结束当前操作、停止 ComfyUI 并备份数据：

```powershell
git -C "D:\ComfyUI\custom_nodes\ComfyUI-Gacha-Master" pull --ff-only
```

复制安装可使用安装器的 `--mode copy --update` 参数。卸载时停止 ComfyUI，将插件目录从 `custom_nodes` 移出即可；任务数据仍保留在独立数据目录中。详见[运行与维护](docs/OPERATIONS.md)。

当前数据库 schema 为 **v6**。升级既有数据库时，迁移前的 SQLite 副本保存在数据库旁，文件名以 `pre-schema-` 开头；回退时使用与旧代码匹配的数据库备份和同一时间点的结果文件。

## 数据与备份

任务数据、结果和导出位于 ComfyUI 的用户目录与输出目录，独立于插件代码：

| 内容 | 默认位置 |
| --- | --- |
| 配置、数据库、原图快照、收据、清理日志与备份 | `<COMFY_USER>/gacha_master/` |
| 候选图和任务清单 | `<COMFY_OUTPUT>/gacha_master/Jobs/` |
| 导出的入选图 | `<COMFY_OUTPUT>/gacha_master/Exports/` |

备份任务时同时保存用户数据目录和结果目录；引用模式的原图、自定义位置的导出文件也应纳入备份。存储清理和删除项目都会永久移除相应文件，操作前可先查看界面列出的范围。

## 兼容范围与当前限制

- 面向本地单用户使用；实测环境为 Windows + ComfyUI 0.45.0，其他版本或节点组合建议先用小任务确认。
- 每个任务绑定画布顶层的一个标准 `LoadImage` 和一个最终 `SaveImage`；原图支持静态 PNG、JPEG 和 WebP；额外保存节点仍按原工作流执行。
- 定向取消默认关闭，需要在目标实例验证后显式开启；执行结果未知时，侧栏会引导人工核验。

更多边界见[已知问题](docs/KNOWN-ISSUES.md)与[公开版本说明](docs/PUBLICATION.md)。

## 常见问题

- **侧栏找不到抽卡大师？** 确认插件装进了运行实例的 `custom_nodes`，目录下直接可见 `__init__.py`；查看启动日志是否有 `IMPORT FAILED`，然后刷新浏览器。
- **工作流预检失败？** 先在原生 ComfyUI 跑通；检查模型、自定义节点、输入 / 保存节点绑定，以及种子是否为直接数值。
- **重启后提示需要核验？** 在恢复面板核对未确定的执行，再显式继续任务；「继续筛选」可单独恢复挑图位置。

反馈问题请附 ComfyUI / Python 版本、插件提交号（`git rev-parse --short HEAD`）、复现步骤和脱敏日志，发到 [GitHub Issues](https://github.com/DDAHAO/ComfyUI-Gacha-Master/issues)。

## 开发与验证

安装 Node.js 后，在仓库根目录使用独立 Python 环境运行回归：

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install "Pillow>=10.1.0" "aiohttp>=3.11.8"
.\.venv\Scripts\python.exe tools/run_regression.py --output-dir test-artifacts/regression
```

## 文档索引

[运行与维护](docs/OPERATIONS.md) · [API](docs/API.md) · [架构](docs/ARCHITECTURE.md) · [测试报告](docs/TEST-REPORT.md) · [已知问题](docs/KNOWN-ISSUES.md) · [公开版本说明](docs/PUBLICATION.md) · [正式验收与授权](docs/PRODUCTION-AUTHORIZATION.md) · [真实验收手册](docs/REAL-ACCEPTANCE-RUNBOOK.md) · [环境说明](docs/ENVIRONMENT.md) · [开发状态](docs/DEVELOPMENT-STATUS.md) · [追溯矩阵](docs/TRACEABILITY.md) · [更新记录](CHANGELOG.md)

## 授权与第三方说明

具体使用授权请联系仓库维护者；第三方组件与素材来源详见 [LICENSE-NOTICE.md](LICENSE-NOTICE.md)。仓库不附带 ComfyUI、模型或用户图片。

## 关于截图

界面截图使用演示数据与演示素材（灯塔、山湖等），任务编号、时间与路径均为演示内容；实际界面以当前版本为准。

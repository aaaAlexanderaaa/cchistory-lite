# CC History Lite

[English](README.md) | 中文

直接从磁盘原生文件浏览、检索和审计 23 款本地 AI 编程工具的会话历史——覆盖 Claude Code、Codex、Cursor、Cline、Roo Code、Antigravity、Gemini CLI、OpenCode 等。

提供 CLI、交互式 TUI 与离线单文件 HTML 报告。**零持久化建库**，对原生目录严格只读；适用于本机、SSH 远端机，也可作为结构化 JSON / SQL 子进程供其他 AI Agent 召回历史。

如果你需要防止上游日志 30 天自动清理的持久化 SQLite 归档、手动项目分拣与本地 Web 界面，请查看完整版 [`aaaAlexanderaaa/cchistory`](https://github.com/aaaAlexanderaaa/cchistory)。

已发布至 npm：[`@cchistory/lite`](https://www.npmjs.com/package/@cchistory/lite)（需要 Node.js >= 22）。

## 快速开始

```bash
npx @cchistory/lite tui                               # 交互式三栏浏览与实时搜索
npx @cchistory/lite stats --calendar                  # 终端费用、缓存命中与 53 周砖墙日历
npx @cchistory/lite report annual-report.html         # 导出离线单文件 HTML 年度简报（默认中文，--lang en 切英文）
npx @cchistory/lite search "retry backoff" --json     # 供脚本或 AI Agent 消费的结构化召回
```

全局安装（`npm install -g @cchistory/lite`）后可直接使用 `cchistory-lite` 与 `cchistory-lite-tui` 命令。

---

## 1. 跨 23 款编程工具浏览、搜索与一键恢复

不复制、不建库，直接原地读取本机已安装的各工具会话。委派子代理会话自动归属在父会话家族下，详情页提供原生恢复命令（`resume_command`）。

```bash
npx @cchistory/lite tui                                   # 项目 -> 会话 -> 轮次交互式浏览器
npx @cchistory/lite latest sessions 10                    # 查看最近会话（适合 SSH 终端）
npx @cchistory/lite search "retry backoff" --source codex # 默认同时检索标题、用户提问与助手回复
npx @cchistory/lite show session sess:codex:...           # 查看对话轮次、工具摘要与恢复命令
```

`search`、`latest`、`shell` 默认按当前工作目录过滤；传 `--dir /path/to/project` 指定目录，传 `--no-dir` 显式进行全机检索。`search` 默认匹配标题、提问与助手回复（加 `--prompts-only` 仅搜标题与提问；加 `--group-by message` 在长会话内逐条分页定位）。

![CC History Lite TUI 浏览项目、轮次、恢复命令与委派子代理](docs/assets/tui-browse.png)

---

## 2. Token 费用审计、Prompt Cache 诊断与离线 HTML 年报

内置 **2,565+ 模型离线定价目录**、条件倍率规则（支持 `--pricing` 校准）与逐次调用级 Prompt Cache 诊断，按工具、模型、项目、角色（`main` vs `subagent`）和多机维度拆解真实开销。

### 终端统计、53 周微树图日历与调用瀑布流

```bash
npx @cchistory/lite stats --since 30d --quota 150         # 成本构成、缓存命中率、异常告警与配额进度
npx @cchistory/lite stats --calendar                      # 53 周比例砖墙微树图日历（或在 TUI 内按 C）
npx @cchistory/lite trace sess:codex:...                  # 逐次 API 调用瀑布流与工具/错误因果拆解
```

多台开发机或轮转备份目录无需传输对话正文，导出无提示词的轻量用量摘要即可在内存合并：

```bash
# 在各台主机或历史归档目录导出（无 prompt 的 JSON / .json.gz）
npx @cchistory/lite stats --since year --host-id linux-build-01 --export-digest linux-build-01.usage.json.gz

# 在主力机内存中合并浏览
npx @cchistory/lite tui --stats --calendar --digest ./digests --since year
```

![CC History Lite TUI 53 周微树图日历](docs/assets/tui-calendar.png)

### 离线单文件 HTML 年度与审计报告

导出单个自包含 HTML 文件，内置样式、矢量 SVG 图表与交互式 Focus+Context 筛选，**零外部 CDN、零网络请求、无需常驻服务**。默认严格不含对话正文与本机路径（加 `--anonymize` 可将项目名与主机名确定性脱敏为 `Project A/B/...` 与 `Host 1/2/...`）。

```bash
npx @cchistory/lite report                                # 默认导出 365 天中文报告（--lang zh）
npx @cchistory/lite report annual-en.html --lang en       # 英文版本
npx @cchistory/lite report audit.html --with-inventory --anonymize --digest ./digests
```

![离线单文件中文 HTML 年度报告](docs/assets/report-annual-zh.png)

---

## 3. 本地 Agent 配置盘点与 AI Agent 结构化记忆召回

### 只读 MCP / 规则 / 技能盘点与跨机 Git 项目合并

自动脱敏密钥名、命令参数与 URL，展示各编程工具加载的 MCP Server、规则、技能与插件，并与近 30 天实际工具调用活跃度做关联：

```bash
npx @cchistory/lite inventory --dir .                     # 脱敏盘点 MCP/规则/技能 + 30 天活跃关联
npx @cchistory/lite ls projects --with-git --envelope --host-id laptop-a > laptop-a.projects.json
npx @cchistory/lite merge-projects laptop-a.projects.json workstation-b.projects.json
```

### 面向 AI Agent 的 JSON 契约、常驻 Shell 与有限只读 SQL

其他编程 Agent 可通过有界字符预算、锚点定位和显式 `read_status` 覆盖率元数据安全检索历史决策（附带现成 Agent 技能文档 [`skills/using-cchistory-lite/SKILL.md`](skills/using-cchistory-lite/SKILL.md)）：

```bash
npx @cchistory/lite agent                                 # 输出自描述 CLI 契约与 JSON Schema 清单
npx @cchistory/lite query --sql "SELECT id, title, last_message_at FROM sessions WHERE is_top_level = TRUE ORDER BY last_message_at DESC NULLS LAST LIMIT 10" --json
```

同一内存快照下执行多步召回，可使用 `cchistory-lite shell --dir /path/to/project --json`：

```json
{"kind":"search","query":"retry backoff","content":"conversation"}
{"kind":"read","turn_ref":"<turn_id>","max_chars":8000}
{"kind":"exit"}
```

---

## 23 款支持的数据源

所有已在磁盘上存在的默认根目录均会自动扫描；也可用 `--source <slot>` 指定单源，或用可重复的 `--source-root <slot>=<path>` 指向自定义或备份目录：

- **稳定支持（10）**：`codex`（含 `.jsonl.zst` 与多 profile）、`claude_code`、`factory_droid`、`amp`、`cursor`、`antigravity`（App / `agy` CLI / IDE / T3 Code / Cindy SQLite 与摘要预索引）、`gemini`（JSON & JSONL 回放）、`openclaw`、`opencode`（SQLite 优先 + 旧 JSON 去重）、`codebuddy`。
- **实验支持（13）**：`cursor_agent`（显式 `--source` 启用防重）、`lobechat`、`accio`、`zcode`、`kimi`、`grok`、`grok_bot`、`deepseek_harness`、`hermes`、`pi`、`oh_my_pi`、`cline`、`roo_code`。

各适配器的默认根目录与细节见英文主说明 [README.md](README.md#supported-sources)。

---

## 零存储与安全护栏

Lite 绝不创建 `~/.cchistory`、`cchistory.sqlite` 或任何持久化状态，所有原生 SQLite 源均以 `readOnly: true` 打开。其他编程工具可边写边读；遇到单源权限拒绝（`EPERM`）时仅隔离该源并继续返回其余历史；传 `--diagnostics` 可在 `stderr` 输出结构化进度、内存预算与上游格式漂移告警，保持 `stdout` JSON 干净。

## 延伸文档

- 完整 CLI 用法、定价校准与源码构建：[`docs/guide/lite.md`](docs/guide/lite.md)
- Agent 集成指南与内置 Skill：[`docs/guide/for-agents.md`](docs/guide/for-agents.md) · [`skills/using-cchistory-lite/SKILL.md`](skills/using-cchistory-lite/SKILL.md)
- 有界证据召回与按消息分组搜索：[`docs/guide/agent-evidence.md`](docs/guide/agent-evidence.md)
- 有限只读 SQL 与常驻 Shell：[`docs/guide/query.md`](docs/guide/query.md)
- 系统架构与分层边界：[`ARCHITECTURE.md`](ARCHITECTURE.md)

MIT 许可证，见 [LICENSE](LICENSE)。

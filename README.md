# Kettu Feishu / Lark Plugin (`feishu-suite`)

面向 Kettu 桌面端与 Web 端的飞书 / Lark 沙箱插件，当前首期包含两大核心能力 + 连接状态自检页：

1. **对话链接卡片（`links` / `link.card`）**
   - 自动识别对话中的飞书 / Lark 链接，以行内引用 + 悬浮详情卡片展示：
     - 云文档（`/docx/{token}`、`/docs/{token}`）：标题、更新时间、可选正文前 400 字摘要
     - 知识库（`/wiki/{token}`）：自动解析底层真实文档类型（Docx / Bitable / Sheet 等）及所在知识库名称
     - 多维表格（`/base/{token}?table=...&view=...`）：解析当前数据表名称、视图 ID 与记录总数
     - 电子表格（`/sheets/{token}?sheet=...`）：解析目标工作表名称、行列规模与 Sheet 总数
     - 幻灯片（`/slides/{token}`）、思维笔记（`/mindnotes/{token}`）、云文件（`/file/{token}`）
2. **`@` 上下文引用（`mentions` / `mention.search` / `mention.content`）**
   - 在 Kettu 输入框键入 `@` 搜索飞书云文档 / 知识库节点，发送消息时自动抓取文档正文、多维表格记录或电子表格结构注入 Agent 上下文。
3. **连接自检视图（`views` `page: true`）**
   - 在 Kettu Marketplace 插件页展示 `App ID`、Token 缓存状态，支持一键测试连通性与清空缓存。

---

## 快速构建与在 Kettu 中加载

> ⚠️ **注意**：Kettu 加载本地开发文件夹时会校验目录下所有文件并拒绝符号链接（`node_modules` 中通常存在 pnpm 软链），因此请务必将构建产物目录 **`dist/`** 添加到 Kettu，而不是项目根目录！

```bash
git clone https://github.com/xiaolfeng/kettu-lark-plugin.git
cd kettu-lark-plugin
pnpm install
pnpm check   # 依次执行 typecheck + vitest + esbuild 打包到 dist/
```

构建完成后会在 `dist/` 生成干净的插件包：

```text
dist/
├── plugin.json
├── assets/icon.png
└── sh.kettu/
    └── main.js
```

### 安装到 Kettu

- **方式 A（本地文件夹调试）**：
  1. 打开 Kettu → **Marketplace（市场）** → **已安装（Installed）** → **添加** → **从文件夹添加**；
  2. 选择本项目构建生成的 `dist` 目录（即 `./dist`，不要直接选根目录，因为本地根目录含 `node_modules` 软链会被拦截）；
- **方式 B（从 GitHub 仓库地址安装）**：
  - `pnpm build` 会同步生成根目录的 `sh.kettu/main.js`（已纳入 Git 跟踪，GitHub 归档包中不含 `node_modules`），推送到 GitHub 后即可在 Kettu 直接输入仓库 URL 安装；
- 确认权限审批卡后，在插件页填入飞书开放平台自建应用的 **App ID** 和 **App Secret**，点击 **测试连接并刷新 Token** 验证即可；
- 后续修改源码后，执行 `pnpm build`，再在 Kettu 插件页点击 **Reload（重新加载）** 即可生效。

---

## 飞书开放平台权限清单

在飞书开放平台创建「企业自建应用」并开启机器人/云文档能力后，建议开通以下只读权限并发布版本：

- `drive:drive:readonly`（读取云空间文件列表与元信息）
- `wiki:wiki:readonly`（解析 `/wiki/` 节点与知识库名称）
- `docx:document:readonly`（读取新版云文档 `raw_content` 摘要与正文）
- `bitable:app:readonly`（读取多维表格元信息、表名与记录）
- `sheets:spreadsheet:readonly`（读取电子表格工作表信息）
- `contact:user.base:readonly`（可选：在卡片字段中显示文档所有者/最近编辑者姓名与职位）

> 请确保目标文档/知识库已向该应用授予阅读权限（或处于应用可见的企业空间范围内）。

---

## 技术约束说明

- 插件脚本运行在 Kettu 的 QuickJS WebAssembly 沙箱（ES2022），不含 Node/DOM 全局对象（如 `URL` / `Buffer` / `require`）；所有 URL 解析与 `esbuild` 单文件打包均已针对该环境处理。
- `link.card` 具有 3000ms 硬超时限制：脚本内置了内存 + `kettu.call('storage.*')` 双层 Token 缓存、同链接并发单飞（Singleflight）以及 1800ms 软预算控制，确保在复杂文档下也能稳定在 3 秒内返回卡片。

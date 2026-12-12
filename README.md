# SConf Studio

轻量、跨平台、服务器零入侵的 **SSH 配置文件安全编辑器** & **配置格式互转工作台**。

专为解决 `vim` / `nano` 直接修改线上 `YAML`、`.env`、`JSON`、`Nginx Conf` 等配置时**无法实时校验、无法格式化、改错难回滚**的痛点而设计。纯 Node.js 构建，打包后单个分发 ZIP 仅约 **310 KB**，拿到解压即可直接运行（无需 `npm install`，也无需在服务器安装任何 Agent）。

---

## 核心特性

- **服务器零入侵（纯 SSH / SFTP 直连）**
  - 无需在远端安装 `vscode-server` 或任何插件，低配 VPS / 生产服务器均可直接使用。
  - 支持密码、本地私钥文件、粘贴 PEM 私钥（及口令）认证；登录成功后本地 AES-256-GCM 加密记住密码，下次一键直连，密码失效时自动清除并提示重输。
  - 支持多标签页编辑，明确区分 `[服务器名]` 与 `[本地]` 来源；左侧远程目录列表自动区分普通/隐藏文件夹与隐藏文件配色。
- **一键探测导入其他 SSH 软件配置**（手动触发）
  - 支持自动探测并批量导入：**MobaXterm**（含绿色便携版）、**Xshell**（6/7/8）、**FinalShell**、**Tabby**、**SecureCRT**、**WindTerm**、**PuTTY**、**OpenSSH / VS Code Remote-SSH**。
  - 自动兼容 UTF-8 / UTF-16 / GBK(GB18030) 编码，中文连接名不乱码；仅读取主机、端口、用户名与私钥路径，不破解也不读取第三方密码。
- **实时语法校验 + 行内红线报错（支持多层嵌套）**
  - 原生支持 **YAML、`.env`、JSON、TOML、INI / Properties、Nginx `.conf`**。
  - **复合与嵌套配置深度校验**：
    - `.env` 内嵌单行/多行 JSON、URL/DSN 连接串、`${VAR}` 未闭合占位符、`*_PORT` 端口越界检查。
    - YAML 内嵌多行配置块（如 K8s `ConfigMap` 里的 `config.json` / `.env` / `nginx.conf`）与 `docker-compose.yml` 环境变量列表 JSON 校验及未加引号陷阱检测。
    - JSON / INI 字段值中嵌套的 JSON 字符串校验。
- **一键格式化（含嵌套格式）**
  - YAML 格式化保留注释；`.env` 格式化保留注释、空行和多行引号值，自动规整内嵌单行/多行 JSON；YAML 内嵌子块自动递归排版；支持 2/4 空格缩进与 Key 排序。
- **安全同步 + Diff 确认 + 远端自动备份回滚**
  - 无论是 `Ctrl+S` 还是点击「同步到服务器」，均强制弹出 **Diff 对比确认框**，存在语法错误默认拦截写入。
  - 写入前自动在远端同级 `.sconf-backups/` 目录保留时间戳备份并保持原文件权限，随时可在「备份历史」中一键回滚。
- **独立「格式互转」工作台**
  - 顶部导航一键切换，左右双栏实时互转：**YAML ↔ Properties**（Spring Boot 嵌套路径、数组下标、`[com.example]` 点号键完整兼容）、**YAML ↔ JSON**、**JSON ↔ Properties**，支持交换左右、一键复制与导出。

---

## 快速开始

### 方式一：直接使用免安装 ZIP（推荐给最终用户）

本机仅需安装 **Node.js 18+**（无需 `npm install`），解压 `sconf-studio.zip` 后：

- **Windows**：双击 `SConfStudio.exe`（无黑窗口，关闭窗口即退出；调试可在终端执行 `node server.cjs`）
- **macOS / Linux**：终端执行 `sh start.sh` 或 `node server.cjs`

启动后会自动打开浏览器访问 `http://127.0.0.1:3847`（如端口被占用会自动顺延）。

可选启动参数：
```bash
# 指定端口
PORT=4000 node server.cjs

# 不自动打开浏览器
node server.cjs --no-open
```

### 方式二：从源码开发与打包

```bash
# 安装依赖（仅纯 JS 依赖，无需编译原生 C++ 模块）
npm install --omit=optional

# 构建并启动
npm run dev

# 仅构建到 dist/
npm run build

# 构建并生成跨平台分发包 sconf-studio.zip
npm run pack

# 运行自动化测试
npm test
```

---

## 快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Ctrl+S` / `Cmd+S` | 远程文件：打开 Diff 确认框同步到服务器；本地文件：导出到本地 |
| `Ctrl+Shift+F` / `Cmd+Shift+F` | 一键格式化当前配置 |
| `Ctrl+F` / `Cmd+F` | 编辑器内搜索与替换 |
| `Esc` | 关闭当前弹窗或右键菜单 |

---

## 安全说明

- 本地服务**仅绑定 `127.0.0.1`**，不对外网或局域网暴露。
- 所有 `/api/*` 接口校验 `Origin` 头，拒绝来自其他网页的跨源请求。
- 已保存的连接配置存放在本机 `~/.sconf-studio/profiles.json`（Unix 权限 `0600`），记住的密码使用本机派生密钥经 AES-256-GCM 加密存储，前端不接触明文密码。

---

## 项目结构

```text
sconf-studio/
├── build.mjs                 # esbuild 打包脚本（产出单文件后端 + 离线前端 + ZIP）
├── package.json
├── src/
│   ├── server/
│   │   ├── index.js          # 本地 HTTP 服务与 REST API
│   │   ├── sshManager.js     # SSH/SFTP 会话、加密凭据存储、远端备份与回滚
│   │   ├── sshImporter.js    # 常见 SSH 客户端配置探测与多编码解码
│   │   ├── validator.js      # 多格式（含嵌套）语法校验与格式化引擎
│   │   ├── converter.js      # YAML / Properties / JSON 互转引擎
│   │   └── diff.js           # 行级 LCS Diff 算法
│   └── client/
│       ├── index.html        # 主界面与独立格式互转工作台
│       ├── styles.css        # 暗色开发工具主题样式
│       └── main.js           # CodeMirror 6 编辑器与交互逻辑
└── test/
    └── verify.mjs            # 端到端自动化验证脚本
```

---

## 自动发版与更新检测（GitHub Actions）

- 仓库内置 [.github/workflows/release.yml](.github/workflows/release.yml)：每次推送到 `master` 分支时，自动读取最新 `v*.*.*` Tag 并将修订号（Patch）+1（如 `v1.0.1` → `v1.0.2`），跑完自动化测试后打包 `sconf-studio.zip` 并自动创建 GitHub Release。
- Actions 构建时会自动将当前仓库地址与版本号注入安装包，应用顶部栏即可一键跳转 GitHub 仓库并自动/手动检测最新版本。
- 本地打包时如需同时启用仓库跳转与更新检测，可在 `package.json` 中添加 `"repository": "https://github.com/你的用户名/仓库名"`。

---

## License

MIT

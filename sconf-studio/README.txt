SConf Studio — 跨平台轻量 SSH 配置文件安全编辑器
================================================

特点：
- 纯 Node.js（免 npm install，免服务器安装任何插件）
- 跨平台（Windows / macOS / Linux 通用同一份 ZIP）
- 支持 YAML / .env / JSON / TOML / INI / Nginx Conf 实时语法校验与一键格式化
- 保存前 Diff 对比 + 自动在远端 .sconf-backups/ 创建时间戳备份 + 一键回滚

启动方式：
- Windows: 双击 start.bat，或在终端执行 node server.cjs
- macOS / Linux: 终端执行 sh start.sh 或 node server.cjs
- 指定端口: PORT=4000 node server.cjs
- 不自动打开浏览器: node server.cjs --no-open

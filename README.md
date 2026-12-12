# qianji-bridge

让 AI 通过 MCP 查询、核对和管理钱迹账单的自托管桥接服务。

> [!IMPORTANT]
> **非官方项目。** 本项目通过钱迹私有 HTTP API 工作，可能受钱迹客户端或服务端更新影响。请妥善保护登录凭据、PAT 和个人账单数据。

## 常用流程

| 场景 | 入口 |
| --- | --- |
| 查询、核对及授权后写入钱迹 | 连接 MCP，使用相应的账单、周期或目录工具。见[使用说明](docs/usage.md) |
| 核对微信 XLSX 或支付宝 CSV | 用本地对账客户端导入、比对和审核，授权后通过 MCP 写入。见[本地批量对账](docs/reconciliation.md) |

## 快速开始

按[部署与配置](docs/deployment.md#快速开始)使用 [Bun](https://bun.sh/) 1.4.5 或更新版本启动源码，或使用 Docker。连接支持 MCP 2026-07-28、Streamable HTTP 和自定义 Authorization Header 的客户端。默认 MCP 地址为 `http://127.0.0.1:3000/mcp`。

## 文档

| 文档 | 内容 |
| --- | --- |
| [工具与能力说明](docs/features.md) | 功能清单、验证基线与已知限制 |
| [部署与配置](docs/deployment.md) | 本地/Docker 启动、MCP 连接、环境变量与数据库 |
| [使用说明](docs/usage.md) | 查询、写入、批量操作、金额及同步规则 |
| [本地批量对账](docs/reconciliation.md) | 本机导入、候选、计划与批次回执 |
| [安全说明](docs/security.md) | 凭据管理、账号隔离、登录安全与调试日志 |
| [兼容性与验收记录（归档）](docs/archive/compatibility-4.5.4.md) | Android 4.5.4-1234 联调细节与历史验证记录 |
| [开发工作流](docs/development-workflow.md) | 分支、工作目录与协作规范 |

## 开发

使用 TypeScript + Bun。贡献前请阅读 [AGENTS.md](AGENTS.md) 和[开发工作流](docs/development-workflow.md)。

```bash
bun install --frozen-lockfile
bun run check
bun run test
python -B -m unittest discover -s test -p read_bill_test.py
docker build -t qianji-bridge:local .
```

Python 测试覆盖本地账单导入，容器构建会执行类型检查和 Bun 测试。镜像发布与升级见[部署与配置](docs/deployment.md#也可以使用-docker)。

## 来源与许可证

本项目基于 [fangzhengjin/qianji-mcp](https://github.com/fangzhengjin/qianji-mcp) 继续开发，非钱迹官方项目；相关贡献与参考项目见[项目来源](docs/features.md#项目来源)。

遵循 [MIT License](LICENSE)，保留原作者及贡献者版权信息。

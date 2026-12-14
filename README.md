# qianji-bridge

桌面 Agent 在本机通过 Bun CLI 核对流水、查询钱迹、执行授权记账。每条命令运行完即退出，无需常驻服务。

> [!IMPORTANT]
> **非官方项目。** 基于钱迹私有 HTTP 协议实现，可能受官方更新影响。登录凭据仅经本机环境变量读取，严禁将账号、密码、本地数据库或真实账单提交到仓库。

## 架构一览

```text
src/
├── core/        协议与基础内核（HTTP 签名、64 位长整无损 JSON、十进制金额、Asia/Shanghai、附件直读与上传）
├── ledger/      单用户 SQLite 同步缓存 + 幂等回执 + 指纹锁 + 写后自动回读核验
├── statement/   纯 TS 本地账单解析（微信 XLSX / 支付宝 CSV & ZipCrypto 加密 ZIP 内存解密）+ 预对账
├── cli.ts       查询、对账、回执与命令入口
└── writes.ts    授权写入的参数校验、JSON Schema 与分发
```

## 快速开始

前置要求：[Bun](https://bun.sh/) `>= 1.4.5`。

```bash
bun install --frozen-lockfile

bun run cli --help
bun run cli schema

# 通过本机环境注入 QIANJI_ACCOUNT 与 QIANJI_PASSWORD 后，只读核对
bun run cli sync
bun run cli context --balances
bun run cli bills --from 2026-01-01 --through 2026-01-31
```

旧的 `bun run mcp` 入口已移除。将桌面 Agent 改为在本仓库执行 `bun run cli`，原数据库和历史回执留在原处。授权变更前运行 `bun run cli schema <操作名>` 查看参数。写入请求只从标准输入读取。

本地 SQLite 缓存与回执默认保存在 `~/.local/share/qianji-bridge/ledger.db`（可通过 `QIANJI_DB_PATH` 自定义，禁止放在 Git 目录内）。

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [工具与 CLI 参考](docs/tools.md) | CLI 命令、写入参数、异常恢复与环境变量 |
| [开发工作流](docs/development-workflow.md) | 分支、验证标准与 PR 协作规范 |
| [AGENTS.md](AGENTS.md) | AI 维护时的模块边界、确定性不变量与安全红线 |

## 开发

```bash
bun install --frozen-lockfile
bun run check      # 链接、Skills、隐私与 TypeScript 类型检查
bun run test       # 全部离线 Bun 单元测试（协议、引擎、纯 TS XLSX/CSV/加密 ZIP、CLI）
```

## 来源与许可证

最初基于 [fangzhengjin/qianji-mcp](https://github.com/fangzhengjin/qianji-mcp) 演进而来，v2 起按本机单用户 AI 场景精简重构。遵循 [MIT License](LICENSE)，第三方声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

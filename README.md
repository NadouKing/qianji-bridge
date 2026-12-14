# qianji-bridge

桌面 Agent 在本机通过 Bun CLI 核对流水、查询钱迹、执行授权记账。每条命令运行完即退出，无需常驻服务。

> [!IMPORTANT]
> **非官方项目。** 基于钱迹私有 HTTP 协议实现，可能受官方更新影响。登录凭据仅经本机环境变量读取，严禁将账号、密码、本地数据库或真实账单提交到仓库。

## 架构一览

```text
src/
├── core/        协议与基础内核（HTTP 签名、64 位长整无损 JSON、十进制金额、Asia/Shanghai、附件直读与上传）
├── ledger/      单用户 SQLite 同步缓存 + 幂等回执 + 指纹锁 + 写后自动回读核验
├── statement/   微信 XLSX、支付宝 CSV / 加密 ZIP 的解析、去重、对账与方案核验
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

## 从流水到记账

1. 用 `reconcile` 对照已有账目，查看每条流水的去向。加 `--save` 可在本机保存清单，后续用 `review` 找回。
2. 逐笔判断用途，按 `schema plan` 把分类和备注从标准输入交给 `plan`。检查合计、原始行和未决事项。
3. 用户授权后用 `apply` 执行指定方案，最后用 `verify` 检查实际账目和后续改动。

方案只处理已确认账户的人民币普通支出。转账、退款、报销、修改等单独用 `schema OPERATION` 和 `write OPERATION`。详见[命令手册](docs/tools.md)。

本地 SQLite 缓存、清单、方案与回执默认保存在 `~/.local/share/qianji-bridge/ledger.db`（可通过 `QIANJI_DB_PATH` 自定义，禁止放在 Git 目录内）。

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

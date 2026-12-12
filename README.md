# qianji-bridge

自托管的钱迹 HTTP MCP 桥接服务与本地对账工具——让 AI 安全地查询、核对并在明确授权后管理钱迹账单。

> [!IMPORTANT]
> **非官方项目。** 本服务基于钱迹私有 HTTP 协议实现，可能受官方客户端或服务端变动影响。请妥善保管登录凭据、PAT 与个人账单数据。

## 整体架构

```text
AI / MCP 客户端 ──(Streamable HTTP + PAT)──▶ qianji-bridge（Bun + SQLite + 持久回执）──▶ 钱迹云端
微信 XLSX / 支付宝 CSV·加密 ZIP ──▶ 本地对账 CLI（Python 标准库内存解析，不上传原件）──▶ 审核授权后经 MCP 写入
```

- **完整账务工具**：账单查询与分页导出、单笔／批量写入、转账／退款／报销、资产／分类／标签／预算／周期任务，以及附件图片直读与上传。
- **多用户隔离与确定性**：独立 PAT 鉴权与账号缓存隔离；64 位长整 ID 保持原始精度，金额统一十进制核算，时区统一处理。
- **可恢复写入链路**：写入前校验账单指纹防止覆盖，结合持久操作回执（`requestId`）避免超时或异常时盲目重发。
- **零依赖本地对账**：`bun run reconcile` 离线解析微信 `.xlsx`、支付宝 `.csv` 与加密 `.zip`（内存解密不落盘明文），仅生成候选供审核。

## 快速开始

前置要求：[Bun](https://bun.sh/) `>= 1.4.5`（使用本地对账 CLI 另需 Python 3），客户端需支持 MCP `2026-07-28` 与 Streamable HTTP。

```bash
bun install --frozen-lockfile
export QIANJI_MCP_ADMIN_PAT="$(openssl rand -hex 24)"
bun run start
```

默认 MCP 入口为 `http://127.0.0.1:3000/mcp`。Docker 部署、环境变量、PAT 签发与微信／支付宝对账步骤见[部署与配置](docs/deployment.md#快速开始)和[本地批量对账](docs/reconciliation.md)。

## 文档导航

| 文档 | 说明 |
| --- | --- |
| [工具与能力说明](docs/features.md) | 完整工具清单、验证基线与已知限制 |
| [部署与配置](docs/deployment.md) | 源码／Docker 启动、MCP 接入、环境变量与数据存储 |
| [使用说明](docs/usage.md) | 查询、写入、批量操作、金额口径与同步规则 |
| [本地批量对账](docs/reconciliation.md) | 微信 XLSX、支付宝 CSV／加密 ZIP 导入、候选匹配与批次回执 |
| [安全说明](docs/security.md) | 凭据管理、账号隔离、登录安全与日志边界 |
| [开发工作流](docs/development-workflow.md) | 分支规范、验证标准与 PR 协作流程 |
| [兼容性与验收记录（归档）](docs/archive/compatibility-4.5.4.md) | 历史协议联调与验收背景（不作现行契约） |

## 开发

贡献或维护前请先阅读 [AGENTS.md](AGENTS.md) 与[开发工作流](docs/development-workflow.md)。

```bash
bun install --frozen-lockfile
bun run check                                              # 链接、Skills、隐私与类型检查
bun run test                                               # 全部离线 Bun 单元测试
python3 -B -m unittest discover -s test -p read_bill_test.py  # 本地账单与加密 ZIP 解析测试
docker build -t qianji-bridge:local .
```

## 来源与许可证

基于 [fangzhengjin/qianji-mcp](https://github.com/fangzhengjin/qianji-mcp) 持续演进，相关贡献与参考见[项目来源](docs/features.md#项目来源)。遵循 [MIT License](LICENSE)。

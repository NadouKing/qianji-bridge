# qianji-bridge 开发导航

本仓库（公开）是纯 TypeScript / Bun 实现的**单用户本机钱迹 AI 桥接工具**，提供桌面 Agent 直接调用的 CLI 及本地账单解析（微信 `.xlsx`、支付宝 `.csv` 与加密 `.zip`）。个人记账习惯由兄弟私有仓库 `bookkeeping-habits` 维护。

## 常用验证命令

```bash
bun run check        # 链接、Skills、隐私与类型检查
bun run typecheck    # TypeScript 类型检查
bun run test         # 全部离线 Bun 单元测试
git diff --check     # 空白与冲突标记检查
```

## 架构分层与不可破坏的不变量

- `src/core/`：钱迹协议与确定性基础件（`protocol.ts`、`attachments.ts`、`ids.ts`、`decimal.ts`、`time.ts`、`fingerprint.ts`、`errors.ts`）。零业务状态、零数据库依赖。
- `src/ledger/`：单用户 SQLite 存储（`store.ts`）、模型映射（`mapper.ts`）与账务引擎（`engine.ts`）。所有写入自带幂等回执（`requestId`）、防覆盖指纹锁（`expectedBills`）与写后同步回读核验。
- `src/statement/`：纯 TS 账单解析（`zip.ts` 内存解密 ZipCrypto、`parser.ts` 解析 XLSX/CSV/ZIP）与只读预对账（`reconcile.ts`）。
- 桌面 Agent 从 `src/cli.ts` 进入。授权写入只接收标准输入 JSON，`src/writes.ts` 定义参数、操作分发及指纹覆盖检查。
- **确定性约束**：
  - 64 位长整业务 ID 必须经 `parseQianjiJson` / `JSON.rawJSON` 保留精度，禁止普通 `Number` 截断。
  - 金额运算统一走 `src/core/decimal.ts`，对外金额统一使用主货币单位（元）。
  - 日期与时区统一走 `src/core/time.ts`（`Asia/Shanghai`）。
  - 附件直读（`readBillImage`）与上传像素校验（`uploadImage`）不得向 CDN 发送账号凭据。

## 协作红线

- 修改前阅读 [开发工作流](docs/development-workflow.md)；提交遵循 [PR 模板](.github/pull_request_template.md)。
- 项目技能位于 `.agents/skills/`：[systematic-bugfix](.agents/skills/systematic-bugfix/SKILL.md)、[pr-verify-and-ship](.agents/skills/pr-verify-and-ship/SKILL.md)、[safe-refactor](.agents/skills/safe-refactor/SKILL.md)。
- **安全与隐私红线**：账号密码、本地 `.db`、真实账单、附件图片、真实响应与运行日志严禁进入 Git 或公开 PR；未经用户明确授权不改动真实账目、不自动合并 PR。

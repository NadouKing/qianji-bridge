# qianji-bridge 开发导航

本仓库是公开的单用户本机 Bun CLI。个人记账习惯由私有仓库维护。操作说明见[命令手册](docs/tools.md)，改代码前读[开发工作流](docs/development-workflow.md)。

## 按任务进入

- `src/cli.ts` 解析命令。`src/writes.ts` 定义直接写入的 Schema、分发和目标指纹校验。
- `src/statement/` 中，`parser.ts` 解读文件，`import.ts` 处理范围与重叠，`reconcile.ts` 核对现有账单，`plan.ts` 保存清单、按分类合计、执行与验收。先逐行确认去向，再合计。扩大查账窗口不能扩大授权范围。
- `src/ledger/` 由 `engine.ts` 提供业务操作，`sync.ts` 同步，`query.ts` 查询，`write.ts` 统一保护写入，`store.ts` 管理 SQLite。所有账目变更共用互斥、幂等回执和回读核验。修改已有账单须核对指纹。方案占用流水和写入回执必须在同一事务内完成。
- `src/core/` 不依赖数据库。长整 ID 用字符串和无损 JSON。金额用 `decimal.ts`，时间用 `time.ts`（上海时区）。附件直读与上传像素校验不得向 CDN 发送账号凭据。

## 验收

- 使用 [safe-refactor](.agents/skills/safe-refactor/SKILL.md)、[systematic-bugfix](.agents/skills/systematic-bugfix/SKILL.md) 或 [pr-verify-and-ship](.agents/skills/pr-verify-and-ship/SKILL.md)。运行 `bun run check`、`bun run test`、`git diff --check`。提交 PR 遵循[模板](.github/pull_request_template.md)。
- 自动化测试只用合成数据与模拟服务。未经明确授权不改真实账目、不自动合并。凭据、本地数据库、真实账单、附件、响应与运行日志不得进入 Git 或公开 PR。

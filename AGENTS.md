# qianji-bridge 开发导航

本仓库是 `NadouKing/qianji-bridge` 个人 fork（公开仓），提供钱迹的 HTTP MCP 服务。个人合计、备注与分类习惯由兄弟仓库 `bookkeeping-habits` 维护。

## 常用验证命令

```bash
bun run check        # 链接、Skills、隐私与类型检查（推荐优先运行）
bun run typecheck    # TypeScript 类型检查
bun run test         # 全部离线 Bun 单元测试
python3 -B -m unittest discover -s test -p read_bill_test.py
git diff --check     # 空白与冲突标记检查
```

## 模块边界与不可破坏的不变量

- **核心入口**：`src/http-server.ts`（HTTP/PAT 路由）、`src/mcp-server.ts`（工具注册与鉴权包装）、`src/qianji-service.ts`（同步与业务规则）、`src/qianji-client.ts`（钱迹私有协议）。本地对账客户端经 MCP 调用，写入沿用服务侧权限、回执和核验链路。
- **确定性约束**：
  - 64 位长整数业务 ID 必须经 `JSON.rawJSON` / `parseQianjiJson` 保留精度，禁止普通 `Number` 截断。
  - 金额运算统一走 `src/decimal.ts`，MCP 金额字段使用主货币单位（如元）。
  - 日期/时区运算统一走 `src/time.ts`，不得散落手写偏移量。
  - 保留本 fork 的附件图片直读/上传能力、PAT 认证及账号隔离；不顺带重置到上游或调整实际部署。

## 文档路由与协作红线

- 修改前阅读 [开发工作流](docs/development-workflow.md)（主分支快进 → 任务分支 → `--repo NadouKing/qianji-bridge` 提 PR）；提交遵循 [PR 模板](.github/pull_request_template.md)。
- 现行文档入口：[README](README.md)、[部署说明](docs/deployment.md)、[使用说明](docs/usage.md)、[本地对账](docs/reconciliation.md)、[模型运行说明](src/server-instructions.md)；历史验收记录归档于 `docs/archive/`（仅作协议背景，不作现行契约）。
- 项目级技能位于 `.agents/skills/`：修 Bug 用 [systematic-bugfix](.agents/skills/systematic-bugfix/SKILL.md)，验证与提 PR 用 [pr-verify-and-ship](.agents/skills/pr-verify-and-ship/SKILL.md)，大文件拆分用 [safe-refactor](.agents/skills/safe-refactor/SKILL.md)。
- **安全与隐私红线**：凭据、PAT、数据库、真实账单、附件、真实响应和运行日志严禁进入 Git 或公开 PR；源码维护授权不包含真实记账、删除账单、部署或重启生产服务；未经明确要求不合并、不发布。

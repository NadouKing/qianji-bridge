---
name: pr-verify-and-ship
description: 在 qianji-bridge 完成改动准备提交、发起 PR 或自检验收时使用：要求实跑验证拿到最新证据、独立审查 Diff（含公开仓隐私红线）并按模板提 PR。
---

# 验证、自审与 PR 交付（Verify & Ship）

确保每次交付都基于最新实测证据、经过独立 Diff 审查，并符合 `NadouKing/qianji-bridge` 的公开仓库与安全红线。

## 1. 证据先行（Verification Before Completion）

宣称“已修复”或“可提交”前，必须在**最后一次编辑之后**实际运行与改动相称的命令，并核对完整退出码：

- TypeScript / 运行时改动：`bun run typecheck`、`bun run test`
- 本地账单解析或 CI 改动：`python3 -B -m unittest discover -s test -p read_bill_test.py`
- 所有改动：`git diff --check`、`git status --short`

禁止凭印象、旧日志或“理论上没问题”跳过实跑。若某项未验证（如 Docker 构建、外部数据库或真实上游联调），必须在 PR 中如实写明。

## 2. 独立 Diff 审查

逐文件通读 `git diff`，按 5 个维度自审：

1. **范围聚焦**：是否严格对应单一主题，无顺手改坏或未说明的变更。
2. **逻辑与边界**：空值、跨币种/浮点精度、时区/跨年、并发与失败回滚是否闭合。
3. **安全与隐私红线（公开仓库）**：确认 diff 与未跟踪文件中**绝无**凭据、PAT、真实账单、附件图片、真实响应、个人 ID、数据库或运行日志。
4. **测试有效性**：新增测试是否真正命中原缺陷路径，而非自圆其说的 mock。
5. **文档与契约同步**：工具 Schema、错误码、环境变量或默认行为变动是否已同步到 `docs/` 与 `src/server-instructions.md`。

## 3. 提交与 PR 规范

1. 按 `docs/development-workflow.md` 在任务分支提交，仅暂存本次相关文件。
2. 创建 PR 时**显式指定仓库和目标分支**：`gh pr create --repo NadouKing/qianji-bridge --base main`。
3. PR 描述遵循 `.github/pull_request_template.md`，写明根因、范围、实际命令验证摘要与未验证项。
4. 未经用户明确要求，不自动合并 PR、不打标签发布、不部署或重启运行中的服务。

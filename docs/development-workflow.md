# 开发工作流

## 分支规范

1. 在干净工作区中更新 `main`，再切任务分支：
   ```bash
   git switch main
   git pull --ff-only origin main
   git switch -c codex/<简短主题>
   ```
2. 保持一 PR 一主题；修改前通读受影响模块，不静默丢弃他人改动。

## 验证与交付

提交 PR 前必须实跑并确认通过：

```bash
bun run check
bun run test
git diff --check
```

- 公开仓库红线：严禁在代码、测试、提交说明或 PR 中包含真实账单、凭据、本地 `.db`、附件图片或个人 ID。
- 创建 PR 显式指向 `NadouKing/qianji-bridge` 的 `main` 分支，按 [PR 模板](../.github/pull_request_template.md) 填写改动与验证证据，未经要求不自动合并。
- 若经用户授权使用真实账号做联调测试，仅操作自己新建的合成测试账单，验收完毕后必须彻底清理并回读确认。

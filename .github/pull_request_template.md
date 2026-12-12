## 改动与根因

- **背景 / 问题**：
- **根因定位**（修 Bug 时填写）：
- **本次范围**（保持一 PR 一主题）：

## 验证与证据

- [ ] `bun run typecheck`
- [ ] `bun run test`
- [ ] `python3 -B -m unittest discover -s test -p read_bill_test.py`（如涉及本地账单解析或 CI）
- [ ] `git diff --check`

关键命令输出摘要（附新增回归测试说明）：

```text
```

## 未验证项与风险

- 

## 提交前自查

- [ ] Bug 修复已附带可复现原问题的回归测试（或已说明为何不适用）
- [ ] Diff 中不含任何真实账单、凭据、PAT、数据库、图片、个人 ID 或运行日志
- [ ] 工具契约、配置或行为变化已同步更新对应文档与 `src/server-instructions.md`
- [ ] PR 目标为 `NadouKing/qianji-bridge` 的 `main` 分支，未顺带合并、发布或修改线上部署

# 工具与 CLI 参考

## 环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `QIANJI_ACCOUNT` | 是 | 钱迹登录账号（仅本机读取，自动缓存并续期会话） |
| `QIANJI_PASSWORD` | 是 | 钱迹登录密码（客户端本地 MD5 后提交，不落盘明文） |
| `QIANJI_DB_PATH` | 否 | 本地 SQLite 路径，默认 `~/.local/share/qianji-bridge/ledger.db` |
| `BILL_ZIP_PASSWORD` | 否 | 加密支付宝 `.zip` 默认解压码（也可用 `--password-env` 指定其他变量名） |

## 13 个 Stdio MCP 工具

启动命令：`bun run mcp`

### 只读与对账

| 工具 | 作用 |
| --- | --- |
| `sync_ledger` | 增量或全量同步账单与目录 |
| `get_context` | 一次返回账本、资产（可选余额）、分类、标签与周期任务 |
| `query_bills` | 按账本、日期（`YYYY-MM-DD`）、类型、分类、资产、标签、关键词或金额过滤，并返回精确收支汇总 |
| `get_bill` | 查单笔或多笔详情及 `fingerprint`；传 `billId` + `imageIndex` 直接查看附件原图 |
| `parse_statement` | 纯内存解析微信 `.xlsx`、支付宝 `.csv` / 加密 `.zip`；传入 `bookId` 时自动与钱迹账单做只读预对账与同卡同备注预归组 |
| `get_operation_status` | 查询指定 `requestId` 的持久回执状态（`confirmed` / `pending` / `uncertain` / `awaitingConfirmation` / `notFound`） |

### 授权后写入（均内置幂等回执与写后同步回读核验）

| 工具 | 作用 |
| --- | --- |
| `create_bills` | 批量创建普通支出（`type=0`）、收入（`type=1`）或待报销支出（`reimbursable=true`） |
| `update_bills` | 批量局部修改普通收支（支持 `expectedBills` 指纹锁，完整保留原附件） |
| `delete_bills` | 批量删除账单（有关联退款或报销时需确认 `cascadeRelatedBills=true`） |
| `manage_transfer` | `create` / `update` 转账或信用卡还款（支持 `fee` 手续费或 `discount` 优惠，二选一） |
| `manage_refund` | `create` / `update` / `delete` 退款子账单 |
| `manage_reimbursement` | `reimburse` 报销待报销账单、`delete` 删除单条报销入账、`cancel` 取消全部报销 |
| `manage_attachments` | `upload` 上传图片并校验 CDN 像素、`attach` 按 `append`/`replace` 关联到账单 |

## 本机 CLI

```bash
bun run cli sync [--full]
bun run cli context [--book ID] [--balances] [--refresh]
bun run cli bills [--book ID] [--from YYYY-MM-DD] [--through YYYY-MM-DD] [--keyword TEXT] [--limit N] [--refresh]
bun run cli bill <billId> [--refresh]
bun run cli parse <file.xlsx|csv|zip> [--password-env ENV]
bun run cli reconcile --file <file1> [--file <file2>] --book <bookId> --from YYYY-MM-DD --through YYYY-MM-DD [--password-env ENV]
```

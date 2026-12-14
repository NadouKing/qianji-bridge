# 桌面 Agent 命令手册

在仓库根目录执行 `bun run cli --help`。以下命令省略 `bun run cli`。正常结果为标准输出的一份 JSON，错误写入标准错误并以非零状态退出。帮助文本除外。无需注册服务。

## 本机配置

- `QIANJI_ACCOUNT` 和 `QIANJI_PASSWORD` 用于首次登录和续期。通过本机环境安全注入，不写入脚本、命令历史或仓库。
- `QIANJI_DB_PATH` 默认为 `~/.local/share/qianji-bridge/ledger.db`。一个账号使用一个库。切换账号时同时更换路径，缓存会话仍有效时，仅改环境变量不会切换登录身份。不同账号续期会报 `ACCOUNT_CHANGED`。
- 同一路径的同步和写入互斥。相邻的 `.lock.db` 仅用于进程锁，进程退出时自动释放。不要删除运行中的锁文件，也不要用多份库同时写同一账号。
- `BILL_ZIP_PASSWORD` 只在当前进程中提供。可通过 `--password-env ENV` 指定其他变量名，不接受解压码命令行参数。

## 先核对

| 命令 | 用途 |
| --- | --- |
| `sync [--full]` | 增量或全量同步账单并使目录缓存失效 |
| `context --refresh [--book ID] [--balances] [--hidden]` | 刷新账本、资产、分类、标签、周期模板。按需包含余额或隐藏项 |
| `bills --book ID --from YYYY-MM-DD --through YYYY-MM-DD --refresh` | 上海时区，含首尾日。支持按金额、类型、标签等筛选，详见帮助。负值写作 `--book=-1` |
| `bill ID [ID ...] --refresh` | 一次刷新最多 100 笔，取得详情与指纹。单笔可加 `--image 1` 读取首张图片，返回 `image.mimeType` 和 `image.data`（Base64） |
| `parse FILE` | 离线解析微信 XLSX、支付宝 CSV 或加密 ZIP。仅在内存中解密 |
| `reconcile --file FILE --book ID --from YYYY-MM-DD --through YYYY-MM-DD` | 只读刷新并匹配整个日期范围。可重复传 `--file`、`--account 付款方式片段=资产ID`、`--alias 商户片段=规范备注` |

`bills` 默认 500 笔，`--limit` 最大 2000。按 `returnedCount` 累加 `--offset` 直到 `hasMore` 为假，翻页时使用同一缓存。汇总覆盖全部匹配结果。单笔和批量读取默认使用已同步缓存。仅在需要刷新时加 `--refresh`。

预对账依据同一资产、规范备注、净额和时间窗内的唯一对应。以最后一笔时间为准，允许相差两天，最多检查跨度 35 天内连续 100 条的合计。未提供账户映射、备注不符或多个候选时查看 `needsReview`。候选 ID 最多展示 5 个。`suggestedGroups` 仅供人工核对，不能直接当作写入请求。

## 授权后写入

先运行 `schema` 列出操作，再用 `schema OPERATION` 查询 JSON Schema。显式授权后，通过标准输入将一次变更的 JSON 传给 `write OPERATION`。不把账单、图片或凭据放进命令行参数。所有 ID 都用字符串，时间为 Unix 秒，金额以元计。

| 操作 | 主要字段 |
| --- | --- |
| `create_bills` | `bills` 数组。明确指定账本、分类、金额及收支类型。待报销用支出加 `reimbursable` |
| `update_bills`、`delete_bills` | `updates` 中用 `billId` 和局部 `patch`。删除用 `deletions`，级联须显式授权并传 `cascadeRelatedBills` 和全部子账单指纹 |
| `create_transfer`、`update_transfer` | 创建用 `transfer`，修改用 `billId` 和 `patch`。还款用 `creditRepayment`，`fee` 与 `discount` 二选一 |
| `create_refund`、`update_refund`、`delete_refund` | 创建用 `refund.sourceBillId` 等，修改或删除用 `refundBillId`，修改另传 `patch` |
| `reimburse_bills`、`delete_reimbursement`、`cancel_reimbursements` | 分别传 `reimbursement`（含 `sourceBillIds`）、`reimbursementBillId`、`sourceBillIds` |
| `upload_bill_image`、`set_bill_images` | 先提交 `imageBase64`，确认像素校验后，按 `billId`、`uploadRequestIds`、`mode`（append 或 replace）关联 |

- 每次操作都需要唯一、稳定的 `requestId`。涉及现有账单时，`expectedBills` 为覆盖每个目标的 `{billId, hash}` 数组，`hash` 取最新 `fingerprint`。确认后仍要核对实际结果。
- 遇到超时、`LEDGER_BUSY` 或结果不明，先查 `status REQUEST_ID` 和实际账目。`confirmed` 返回原结果，`pending`、`uncertain`、`notFound` 都不能作为重发依据。不要换 ID 盲重试。
- 仅当 `awaitingConfirmation` 且用户明确同意报销迁移时，保留原请求 ID 和业务参数，在 `reimbursement` 中加 `confirmReimbursementUpgrade: true`。

# 本地批量对账

仓库提供 `bun run reconcile`，把导入、查询、候选匹配与写入回执串成可复用流程。默认只读；候选不会自动变成账单。

在本机源码目录完整安装项目依赖（含客户端 SDK）和 Python 3。Docker 镜像运行服务端，CLI 单独在本机运行。CSV、XLSX 及 ZIP（含支付宝官方加密 ZIP）均通过 Python 标准库在内存中解析，不上传原始文件，也不落盘明文 CSV。PDF 和 OCR 不在此客户端范围内。

## 私人目录与连接

输出文件必须放在所有 Git 工作目录之外。原始文件不会被覆盖，已有输出也不会静默覆盖。导入文件、目录快照、映射、计划、图片地址和回执都是私人资料。

PowerShell 中可使用：

```powershell
$privateDir = Join-Path $env:LOCALAPPDATA 'qianji-reconciliation'
New-Item -ItemType Directory -Path $privateDir -Force | Out-Null
```

从现有私人配置设置 `QIANJI_MCP_URL`（也支持 `QIANJI_MCP_PUBLIC_URL`）与 `QIANJI_MCP_PAT`；不将 PAT 放在命令参数、URL、仓库或截图中。只接受 HTTPS 或回环 HTTP。账号未绑定或登录过期时通过既有 MCP 登录流程处理，CLI 不索要钱迹密码。

默认寻找 Python 3，也可用 `BILL_PYTHON` 或 `import --python <可执行文件>` 明确指定。终端仅输出数量或状态，私人结果写入指定文件。

## 导入与查询

```powershell
bun run reconcile import '<微信导出文件.xlsx>' --output "$privateDir/wechat.json"
bun run reconcile import '<支付宝导出文件.csv>' --output "$privateDir/alipay.json"
# 支付宝加密 ZIP：解压码通过环境变量传入，禁止直接写在命令行参数中
$env:BILL_ZIP_PASSWORD = '<当次解压码>'
bun run reconcile import '<支付宝导出文件.zip>' --output "$privateDir/alipay.json"
Remove-Item Env:BILL_ZIP_PASSWORD
bun run reconcile snapshot --book '<当次确认的账本ID>' --from 2024-01-01 --through 2024-12-31 --output "$privateDir/snapshot.json"
```

以上日期为虚构示例，使用时填写本轮范围。导入自动识别说明行、表头、UTF-8／GB18030、CSV 引号换行与 XLSX 共享字符串；`.zip` 支持自动定位包内唯一 `.csv`／`.xlsx`（自动忽略 `__MACOSX` 等元数据文件），加密包按 `BILL_ZIP_PASSWORD` 或 `--password-env <变量名>`（直接调用 `scripts/read-bill.py` 还支持 `--password-stdin`）在内存中解密解析，避免临时明文文件落盘。金额转为整数分，订单号保留字符串；无表头、多张候选表、重复交易或非法金额会报错。CSV 的 `sourceRow` 是逻辑记录序号，XLSX 是工作表行号。

`snapshot` 按 Asia/Shanghai 解释输入日期，先刷新再读取全部分页，并保存当前账号、资产、分类、标签与读取时间。`match` 只分析快照范围，并报告源文件中范围外的记录数。

## 候选与附件

私人规则文件格式如下，标识和名称都是虚构示例，使用时从当次目录确认：

```json
{
  "accounts": [{"contains": "Fixture银行卡", "assetId": "11"}],
  "aliases": [{"source": "Fixture收款公司", "target": "Fixture商店"}]
}
```

`contains` 只是支付方式中的字面子串，同一条记录命中多个不同资产时不自动选择。别名只用于找候选，不是身份或交易相同的证明；不根据一次匹配自动学习。

```powershell
bun run reconcile match --input "$privateDir/wechat.json" --input "$privateDir/alipay.json" --snapshot "$privateDir/snapshot.json" --rules "$privateDir/rules.json" --output "$privateDir/review.json"
bun run reconcile details --ids '<账单ID>,<账单ID>' --fresh --output "$privateDir/details.json"
```

- 普通成功支出按账户、实扣、日期范围寻找单笔候选，名称冲突保留为候选，不判定已经记账。
- 同账户、同商户查找时间顺序上连续的合计候选，每组最多 100 笔、默认跨度 35 天，支持两种来源共同组成合计。不枚举任意子集来凑数。
- 候选可以重叠，尚未找到候选也不等于漏记。部分退款、报销、转账、理财、混合支付、不同名称的跨商户合计和跨币种留待人工核实。
- `details` 使用 `get_bills` 批量读取详情及图片地址，`--fresh` 先同步账单；查看图片仍需客户端实际下载和解码，不向 CDN 发送 PAT。
- 返回的缓存读取时间不代表同步时间；最近同步时间只记录服务当前进程确认的同步，重启后可能为 null。每条详情另附 `fingerprint`，供写入前检查是否变化。

## 写入计划与回执

候选报告不会自动生成写入计划。用户明确授权后，单独准备包含账号、账本和操作的私人计划；执行前仍需核实用途、账户、分类和重复账目。

计划格式示例（均为虚构值）：

```json
{
  "version": 1,
  "batchId": "fixture-batch",
  "accountUid": "fixture-account",
  "bookIds": ["1"],
  "expectedBills": [],
  "operations": [{
    "id": "buy-supplies",
    "tool": "create_bills",
    "arguments": {"bills": [{
      "bookId": "1", "time": 1700000000, "type": 0,
      "money": 3, "assetId": "11", "categoryId": "2", "remark": "示例用品"
    }]}
  }]
}
```

允许普通创建／修改、转账、退款及报销，不包含删除或账号管理。新增账目必须明确账本；修改及关联源账单必须提供 `expectedBills: [{"billId": "...", "hash": "..."}]`，hash 使用已审核的 `details` fingerprint。

```powershell
# 只校验计划结构，不连接服务，不写账
bun run reconcile apply --plan "$privateDir/plan.json"
# 仅在取得本次记账授权并审核计划后执行
bun run reconcile apply --plan "$privateDir/plan.json" --journal "$privateDir/receipt.json" --apply
```

写入前确认账号、刷新并核对源账本与 fingerprint；已变化时停止。检查不是远端原子锁，执行期间仍应避免同时从 App 修改相同字段。

启用服务端持久回执时，CLI 为每项操作按原计划生成稳定 `requestId`，并传入该项关联账单经审核的 `expectedBills`。已有计划显式填写这两个字段时沿用原请求号，并校验逐项指纹与顶层审核结果一致。应用计划要求服务提供 `get_operation_status`。现行服务明确返回 `OPERATIONS_NOT_CONFIGURED` 时才使用本地批次回执。其他查询失败须停止写入。

本地回执在请求发送前记录 `pending`，成功后记为 `confirmed`。超时、部分成功或响应不明时，保留错误并停止。使用同一计划和同一本地回执重新运行时，CLI 跳过已确认项。对使用自动请求号的未确认项，先查询原服务端回执，只有已确认且返回可用结果才补记为完成并继续核对余项。手动填写的请求号由调用方自行核实。`pending`、`uncertain` 或 `notFound` 时保留原状态，禁止重发。

回执的权威状态存入同路径的 `.sqlite` 配套文件，采用 SQLite `DELETE` 日志与 `synchronous=EXTRA` 提交；JSON 是可读镜像。请同时备份和保留两者。只剩 JSON 时先核对账目并找回原 SQLite 回执，CLI 会停止写入。恢复时先在独占锁内读取已确认进度，只检查尚未执行操作的源账单；全部完成的批次仅核对账号，不再用旧 fingerprint 阻止跳过。

并发使用同一回执会被拒绝。崩溃遗留的锁需要先核实进程及远端状态，禁止删回执或改状态后重发。报销返回 `awaitingConfirmation` 时，CLI 停在原操作。用户明确同意后，可按[报销迁移](usage.md#报销迁移)通过 MCP 用原请求号和原账单指纹继续，再用原计划和原本地回执恢复批次。

## 离线验证

开发验证命令见 [README](../README.md#开发)。

解析和恢复测试使用虚构文件、内存数据库及 mock MCP／上游响应，不连接个人服务或真实数据库。

真实验证应另行授权，在仓库外保存结果，并区分导入、实时查询、候选匹配、写入前检查与实际写入的通过范围。检查 `list_books` 返回的真实账本；`--book -1` 是初始账本，不表示全部账本。

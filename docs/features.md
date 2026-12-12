# 工具与能力说明

> 以下内容对应仓库当前实现，不代表所有钱迹客户端版本均通过验证。

## 现在能做什么

以下是当前仓库的功能入口。实际服务提供的工具及参数以客户端 `listTools()` 返回为准。

| 使用场景 | 工具 |
|---|---|
| 账号登录与解绑 | `connect_qianji`、`disconnect_qianji` |
| 查询基础数据 | `list_books`、`list_book_members`、`list_assets`、`list_categories`、`list_tags`、`get_user_info` |
| 查询借入或借出详情 | `list_debt_accounts` |
| 查询、统计与刷新账单 | `list_bills`、`get_bill`、`get_bills`、`get_bill_statistics`、`refresh_cache` |
| 查询预算使用情况 | `get_budget` |
| 设置单项总预算或分类预算 | `set_budget` |
| 普通收支或待报销支出批量创建与修改 | `create_bills`、`update_bills` |
| 删除普通收支、待报销支出、转账或还款 | `delete_bills` |
| 转账与信用卡还款 | `create_transfer`、`update_transfer` |
| 周期设置 | `list_repeat_tasks`、`create_repeat_transfer`、`create_repeat_task`、`update_repeat_task`、`set_repeat_task_enabled`、`delete_unused_repeat_task`。按[周期记账流程](usage.md#周期记账)选择入口 |
| 显式启用的本机恢复 | `recover_asset_bills`、`rebuild_reimbursement`、`recover_debt_wallet`、`restore_bill_category`、`restore_asset_balance`、`discard_unused_wallet` |
| 退款 | `create_refund`、`update_refund`、`delete_refund` |
| 报销 | `reimburse_bills`、`delete_reimbursement`、`cancel_reimbursements` |
| 分类管理 | `create_categories`、`create_subcategories`、`update_categories`、`delete_categories`、`check_category_deletion`、`move_category`、`reorder_categories`、`list_category_icons` |
| 标签管理 | `create_tag_groups`、`delete_tag_groups`、`create_tags`、`update_tags`、`delete_tags`、`archive_tags`、`reorder_tags`、`reorder_tag_groups` |
| 持久请求回执 | `get_operation_status`，启用后业务写入必须传 `requestId`，修改或关联已有账单还需 `expectedBills` |
| 已结束操作的限定复核 | `verify_rejected_bill_operation`、`verify_future_repeat_creation`、`verify_debt_creation`、`verify_debt_deletion` |
| 查看、上传及关联账单图片 | `get_bill` 的 `imageIndex`、`upload_bill_image`、`set_bill_images` |
| 账本、资产基础管理及标签组改名 | `get_catalog_object`、`manage_catalog_object` |
| CSV/JSON 摘要导出 | `export_bills` |
| 账号时区 | `get_time_zone`、`set_time_zone` |
| 原生借贷及未来分期 | `get_debt_details`、`manage_debt`、`list_installments`、`manage_installment` |
| PAT 管理，仅超级管理员 | `list_pats`、`create_pat`、`delete_pat` |

## 验证范围与已知限制

请求版本标识已更新到 Android 官网正式版 **4.5.6-1256**，已通过 APK 元数据、请求头和离线测试核验。真实服务联调记录对应 Android **4.5.4-1234**。见[钱迹官方更新日志](https://docs.qianjiapp.com/change-log/change_log_android.html)和[兼容性与验收记录](archive/compatibility-4.5.4.md)。

- 常用收支、转账、信用卡还款、退款、报销、分类/标签管理、跨币种和月预算已在授权的测试资源上验证，并核对写入后的金额和余额
- `get_bill` 可按序号返回单张原图；支持读取图片内容的 MCP 客户端可直接查看。超长图可能被 CDN 以图片面积过大拒绝处理
- 年度预算设置、父子分类预算写入及部分异常登录状态只有离线覆盖
- 目录编辑、周期、分期、分页导出、时区、借贷本金和附件的上线前验收范围见[隔离服务验收记录](archive/capability-upgrade.md)
- 新建资产和新借贷限明确 CNY，分期限独立 CNY 信用账户及未来起始日期；尚不支持历史分期回补、提前还款、修改已生成分期账单或跨币种借贷
- 分类“连账单删除”不会回滚账户余额；需要回滚时应先正常删除账单、核对余额，再删除空分类
- `list_tags` 仍不展示空标签组，已知组 ID 可用 `get_catalog_object` 查询并改名；删除标签后历史账单可能保留旧标签 ID
- 预算设置需读取并提交完整期间列表，服务会保留其他额度并回读核对，但无法保证与 App 同时编辑时的原子性

恢复工具的适用范围、执行顺序和失败处理见[本机恢复流程](usage.md#本机恢复)。

## 项目来源

先感谢钱迹和这些开源作者。本项目在已有工作上继续完善，保留来源和许可证。

| 来源 | 与本项目的关系 |
|---|---|
| [钱迹官网](https://www.qianjiapp.com/) · [官方使用指南](https://docs.qianjiapp.com/) | 钱迹是实际保存、同步和展示账目的应用；本项目对接它的服务，协议行为参考 Android 客户端实现 |
| [fangzhengjin/qianji-mcp](https://github.com/fangzhengjin/qianji-mcp) | 本仓库直接 fork 的 TypeScript 上游，提供 MCP 服务、登录认证、同步缓存和基础账单操作 |
| [apsuadwf 的分类与标签贡献（PR #3）](https://github.com/fangzhengjin/qianji-mcp/pull/3) | 移植其中两个提交的分类与标签管理能力，保留作者信息，继续修复和验证 |
| [Nevery-qiao/qianji-agent](https://github.com/Nevery-qiao/qianji-agent) | 原生借贷、分期和目录协议的交叉参考，未接入其执行器或私人数据存储 |
| [ljq29/MCP_qianji](https://github.com/ljq29/MCP_qianji) | 调研和试用过的 Python 实现，作为功能与使用体验参考；当前服务仍以 TypeScript 上游为基础 |

**这是个人维护的非官方项目，不是钱迹官方推出的 MCP 服务。** 它通过钱迹私有 HTTP API 工作，接口可能随客户端升级变化；上面的开源项目也不能视为钱迹官方背书。

协议参考来源的 MIT 声明见 [第三方声明](../THIRD_PARTY_NOTICES.md)。

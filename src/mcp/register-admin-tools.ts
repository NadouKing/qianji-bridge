import * as z from "zod/v4";

import { requireAdmin } from "../auth.ts";
import { AppError } from "../errors.ts";
import {
  publicCreatedPat,
  publicPatMetadata,
  readAnnotations,
  toolResult,
  type McpToolDeps,
} from "./helpers.ts";
import { createdPatSchema, patMetadataSchema } from "./schemas.ts";

/** 注册仅超级管理员可调用的 PAT 管理工具。 */
export function registerAdminTools(deps: Pick<McpToolDeps, "server" | "store" | "principal" | "bindingTickets">): void {
  const { server, store, principal, bindingTickets } = deps;

  server.registerTool(
    "list_pats",
    {
      description: "列出全部超级管理员和普通用户 PAT",
      inputSchema: z.strictObject({}).meta({ required: [] }),
      outputSchema: z.object({ results: z.array(patMetadataSchema).describe("PAT 元数据列表，不包含 Token") }),
      annotations: readAnnotations,
    },
    async (_input, ctx) => toolResult(async () => {
      requireAdmin(principal);
      return { results: (await store.listPats()).map(publicPatMetadata) };
    }, ctx, principal, bindingTickets),
  );

  server.registerTool(
    "create_pat",
    {
      description: "创建可选关联已有钱迹账号的普通用户 PAT，完整 PAT 仅在创建响应中返回一次，此后不可再查",
      inputSchema: z.strictObject({
        remark: z.string().min(1).max(100).describe("用于识别 PAT 用途或持有人的备注"),
        accountId: z.number().int().positive().nullable().optional()
          .describe("要关联的已有钱迹账号内部标识，null 表示暂不绑定"),
        expiresAt: z.number().int().positive().nullable().optional()
          .describe("过期时间，Unix 秒，省略时默认 90 天后，null 表示永不过期"),
      }),
      outputSchema: z.object({
        pat: createdPatSchema.describe("新创建的 PAT"),
        message: z.string().describe("新 PAT 的用户交付模板"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ remark, accountId, expiresAt: inputExpiresAt }, ctx) => toolResult(async () => {
      requireAdmin(principal);
      const now = Math.floor(Date.now() / 1000);
      const expiresAt = inputExpiresAt === undefined ? now + 90 * 24 * 60 * 60 : inputExpiresAt;
      if (expiresAt !== null && expiresAt <= now) {
        throw new AppError("INVALID_PAT_EXPIRY", "PAT 过期时间必须晚于当前时间");
      }
      const pat = await store.createPat(remark, expiresAt, accountId ?? null);
      const created = publicCreatedPat(pat);
      return {
        pat: created,
        message: "请将 pat.token 原样填入下方模板的代码块后，只向用户返回填入后的内容，不要省略、改写、重排或补充说明，不要输出本段提示\n\n钱迹 PAT 已生成，请立即保存，完整 PAT 仅显示一次\n\n```\n{pat.token}\n```",
      };
    }, ctx, principal, bindingTickets),
  );

  server.registerTool(
    "delete_pat",
    {
      description: "永久删除普通用户 PAT，并在关联账号不再被其他 PAT 使用时删除其本地数据，超级管理员 PAT 不可通过本工具删除",
      inputSchema: z.strictObject({ id: z.number().int().positive().describe("要永久删除的普通用户 PAT 内部标识") }),
      outputSchema: z.object({
        deleted: z.literal(true).describe("PAT 已删除"),
        id: z.number().int().positive().describe("已删除的 PAT 内部标识"),
        accountDataDeleted: z.boolean().describe("是否因关联账号不再被其他 PAT 使用而删除其全部本地数据"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }, ctx) => toolResult(async () => {
      requireAdmin(principal);
      if (bindingTickets.isPatActive(id)) {
        throw new AppError("BINDING_LINK_IN_USE", "该 PAT 正在绑定钱迹账号，请稍后再删除", 409);
      }
      const result = await store.deletePat(id);
      if (!result) throw new AppError("PAT_NOT_FOUND", "普通用户 PAT 不存在", 404);
      bindingTickets.revokePat(id);
      return { deleted: true as const, id, accountDataDeleted: result.localDataDeleted };
    }, ctx, principal, bindingTickets),
  );
}

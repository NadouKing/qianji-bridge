import {
  inputRequired,
  type CallToolResult,
  type InputRequiredResult,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import type * as z from "zod/v4";

import {
  BindingTicketManager,
  requireAccountPrincipal,
  type AuthenticatedPat,
} from "../auth.ts";
import type { DataStore, PatRecord } from "../data-store.ts";
import { AppError, errorToolResult } from "../errors.ts";
import type { MoneyTrackService } from "../qianji-service.ts";
import type { createdPatSchema, patMetadataSchema } from "./schemas.ts";

export interface McpToolDeps {
  server: McpServer;
  service: MoneyTrackService;
  store: DataStore;
  principal: AuthenticatedPat;
  bindingTickets: BindingTicketManager;
}

export const readAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export const writeAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

export const destructiveAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const bindingExpiryFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  dateStyle: "medium",
  timeStyle: "medium",
  hour12: false,
});

/** 重新验证请求身份并返回已绑定的账号 ID。 */
export async function userId(principal: AuthenticatedPat, store: DataStore): Promise<number> {
  return (await requireAccountPrincipal(principal, store)).accountId;
}

/** 构造不包含明文令牌的公开 PAT 元数据。 */
export function publicPatMetadata(pat: PatRecord): z.infer<typeof patMetadataSchema> {
  return {
    id: pat.id,
    accountId: pat.accountId,
    uid: pat.uid,
    role: pat.role,
    remark: pat.remark,
    expiresAt: pat.expiresAt,
    createdAt: pat.createdAt,
  };
}

/** 构造一次性包含明文令牌的 PAT 创建结果。 */
export function publicCreatedPat(pat: PatRecord): z.infer<typeof createdPatSchema> {
  return { ...publicPatMetadata(pat), token: pat.token };
}

/** 执行业务工具并统一处理结构化结果、连接引导和安全错误。 */
export async function toolResult<T extends object>(
  action: () => Promise<T>,
  ctx: ServerContext | undefined,
  principal: AuthenticatedPat,
  bindingTickets: BindingTicketManager,
  project?: (output: T) => {
    structured: object;
    image?: Extract<CallToolResult["content"][number], { type: "image" }>;
  },
): Promise<CallToolResult | InputRequiredResult> {
  try {
    const output = await action();
    const { structured, image } = project?.(output) ?? { structured: output };
    const content: CallToolResult["content"] = [{ type: "text", text: JSON.stringify(structured) }];
    if (image) content.push(image);
    return {
      content,
      structuredContent: structured as Record<string, unknown>,
    };
  } catch (error) {
    if (
      ctx &&
      error instanceof AppError &&
      ["QIANJI_ACCOUNT_NOT_BOUND", "QIANJI_TOKEN_INVALID"].includes(error.code)
    ) {
      const tokenExpired = error.code === "QIANJI_TOKEN_INVALID";
      const response = ctx.mcpReq.inputResponses?.connect_qianji;
      const action = response && typeof response === "object" && "action" in response
        ? response.action
        : undefined;
      if (action === "decline" || action === "cancel") {
        return errorToolResult(new AppError("QIANJI_CONNECTION_CANCELLED", "钱迹账号连接未完成"));
      }
      if (action === "accept") {
        return errorToolResult(new AppError(
          error.code,
          `${tokenExpired ? "重新绑定" : "绑定"}尚未生效，请确认连接页面已显示成功后重试`,
          error.httpStatus,
        ));
      }
      const link = issueConnectionLink(principal, bindingTickets);
      const request = {
        message: tokenExpired
          ? `钱迹登录状态已失效，请重新连接后返回原操作\n\n${link.message}`
          : `请连接钱迹账号后返回原操作\n\n${link.message}`,
        url: link.url,
      };
      return inputRequired({
        inputRequests: {
          connect_qianji: inputRequired.elicitUrl(request),
        },
      });
    }
    return errorToolResult(error);
  }
}

/** 复用统一依赖执行已绑定账号的业务工具回调。 */
export function boundToolResult<T extends object>(
  deps: Pick<McpToolDeps, "store" | "principal" | "bindingTickets">,
  ctx: ServerContext | undefined,
  action: (accountId: number) => Promise<T>,
  project?: (output: T) => {
    structured: object;
    image?: Extract<CallToolResult["content"][number], { type: "image" }>;
  },
): Promise<CallToolResult | InputRequiredResult> {
  return toolResult(
    async () => action(await userId(deps.principal, deps.store)),
    ctx,
    deps.principal,
    deps.bindingTickets,
    project,
  );
}

/** 复用同一 ticket 管理器签发用户可直接打开的一次性连接链接。 */
export function issueConnectionLink(
  principal: AuthenticatedPat,
  bindingTickets: BindingTicketManager,
): { url: string; expiresAt: number; message: string } {
  const connectUrl = new URL("/connect", principal.resource);
  const bindingTicket = bindingTickets.issue(principal.patId);
  connectUrl.searchParams.set("ticket", bindingTicket.token);
  const expiryTime = bindingExpiryFormatter.format(bindingTicket.expiresAtMs);
  const url = connectUrl.href;
  return {
    url,
    expiresAt: Math.floor(bindingTicket.expiresAtMs / 1000),
    message: `钱迹绑定链接已生成：[点击绑定钱迹](${url})\n\n有效期至 **${expiryTime}（北京时间）**，只能使用一次！\n\n若链接被内置浏览器拦截，请复制以下完整地址到系统浏览器：\n\n\`\`\`\n${url}\n\`\`\``,
  };
}

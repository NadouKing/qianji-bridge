import { toErrorPayload } from "./core/errors.ts";
import { LedgerEngine } from "./ledger/engine.ts";
import { LedgerStore } from "./ledger/store.ts";
import { defaultDbPath, startStdioMcp } from "./mcp.ts";
import { parseStatementFile } from "./statement/parser.ts";
import { reconcileRecords } from "./statement/reconcile.ts";

const HELP = `qianji-bridge v2（本机单用户 AI 记账桥接）

用法：
  bun run mcp                                   启动 Stdio MCP 服务
  bun run cli sync [--full]                     同步钱迹账单与目录
  bun run cli context [--book ID] [--balances] [--refresh]
  bun run cli bills [--book ID] [--from YYYY-MM-DD] [--through YYYY-MM-DD] [--keyword TEXT] [--limit N] [--refresh]
  bun run cli bill <billId> [--refresh]         查看单笔详情与指纹
  bun run cli parse <file> [--password-env ENV] 纯内存解析微信 .xlsx / 支付宝 .csv / 加密 .zip
  bun run cli reconcile --file <file> [--file <file2>] --book ID --from YYYY-MM-DD --through YYYY-MM-DD [--password-env ENV]

环境变量：
  QIANJI_ACCOUNT / QIANJI_PASSWORD   钱迹登录凭据（仅本地使用）
  QIANJI_DB_PATH                     本地 SQLite 缓存与回执路径（默认 ~/.local/share/qianji-bridge/ledger.db）
  BILL_ZIP_PASSWORD                  加密支付宝 ZIP 默认解压码（禁止直接传入命令行参数）`;

function parseArgs(argv: string[]) {
  const flags = new Map<string, string[]>();
  const positional: string[] = [];
  const boolFlags = new Set(["full", "balances", "refresh", "hidden", "help"]);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const key = token.slice(2);
    if (boolFlags.has(key)) {
      flags.set(key, ["true"]);
      continue;
    }
    const val = argv[++i];
    if (!val || val.startsWith("--")) throw new Error(`选项 --${key} 缺少参数值`);
    flags.set(key, [...(flags.get(key) ?? []), val]);
  }
  const get = (k: string) => flags.get(k)?.[0];
  const getAll = (k: string) => flags.get(k) ?? [];
  const has = (k: string) => flags.has(k);
  return { positional, get, getAll, has };
}

export async function runCli(argv: string[]): Promise<void> {
  const cmd = argv[0];
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(HELP);
    return;
  }
  if (cmd === "mcp") {
    await startStdioMcp();
    return;
  }
  const args = parseArgs(argv.slice(1));

  if (cmd === "parse") {
    const file = args.positional[0];
    if (!file) throw new Error("请提供账单文件路径（.xlsx / .csv / .zip）");
    const parsed = await parseStatementFile(file, { passwordEnv: args.get("password-env") });
    console.log(JSON.stringify(parsed, null, 2));
    return;
  }

  const store = new LedgerStore(defaultDbPath());
  const engine = new LedgerEngine({ store });
  try {
    if (cmd === "sync") {
      console.log(JSON.stringify(await engine.sync({ full: args.has("full") }), null, 2));
    } else if (cmd === "context") {
      console.log(JSON.stringify(await engine.getContext({
        bookId: args.get("book"),
        includeBalances: args.has("balances"),
        includeHidden: args.has("hidden"),
        refresh: args.has("refresh"),
      }), null, 2));
    } else if (cmd === "bills") {
      console.log(JSON.stringify(await engine.queryBills({
        bookId: args.get("book"),
        startDate: args.get("from"),
        endDate: args.get("through"),
        remarkKeyword: args.get("keyword"),
        limit: args.get("limit") ? Number(args.get("limit")) : undefined,
        refresh: args.has("refresh"),
      }), null, 2));
    } else if (cmd === "bill") {
      const id = args.positional[0];
      if (!id) throw new Error("请提供 billId");
      console.log(JSON.stringify(await engine.getBill(id, { refresh: args.has("refresh") }), null, 2));
    } else if (cmd === "reconcile") {
      const files = args.getAll("file");
      const bookId = args.get("book");
      if (!files.length || !bookId) throw new Error("reconcile 需要至少一个 --file 与 --book");
      const parsed = await Promise.all(files.map((f) => parseStatementFile(f, { passwordEnv: args.get("password-env") })));
      const from = args.get("from");
      const through = args.get("through");
      const records = parsed.flatMap((p) => p.records).filter((r) => {
        if (from && r.dateTime.slice(0, 10) < from) return false;
        if (through && r.dateTime.slice(0, 10) > through) return false;
        return true;
      });
      const queried = await engine.queryBills({ bookId, startDate: from, endDate: through, limit: 2000, refresh: true });
      console.log(JSON.stringify(reconcileRecords(records, queried.bills), null, 2));
    } else {
      throw new Error(`未知子命令：${cmd}（使用 --help 查看帮助）`);
    }
  } finally {
    store.close();
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2)).catch((error) => {
    console.error(JSON.stringify({ error: toErrorPayload(error) }));
    process.exit(1);
  });
}

import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { AppError, toErrorPayload } from "./core/errors.ts";
import { normalizeAssetId } from "./core/ids.ts";
import { LedgerEngine } from "./ledger/engine.ts";
import { LedgerStore } from "./ledger/store.ts";
import { parseStatementFile } from "./statement/parser.ts";
import { apply, plan, planSchema, reconcile, show, verify } from "./statement/plan.ts";
import { parseDayBoundary } from "./core/time.ts";
import { schema, write } from "./writes.ts";

const HELP = `钱迹桌面记账 · bun run cli <命令>
  sync [--full]
  context [--book ID] [--balances] [--hidden] [--refresh]
  bills [--book ID] [--from YYYY-MM-DD] [--through YYYY-MM-DD] [--keyword TEXT]
        [--start-time SEC] [--end-time SEC] [--type N] [--asset ID] [--category ID]
        [--tag ID] [--min N] [--max N] [--sort timeDesc|timeAsc|moneyDesc|moneyAsc]
        [--limit 1..2000] [--offset N] [--refresh]
  bill ID [ID ...] [--image N] [--refresh]
  parse FILE [--password-env ENV]
  reconcile --file FILE [--file FILE ...] --book ID [--from YYYY-MM-DD] [--through YYYY-MM-DD]
            [--account 付款方式片段=资产ID] [--alias 商户片段=备注] [--password-env ENV] [--save]
  review [ID]            查看近期清单，或按 ID 恢复清单和方案
  plan REVIEW_ID         从标准输入读取分类决定，保存方案，不写钱迹
  apply PLAN_ID --confirm  经授权后执行该方案中的普通支出
  verify PLAN_ID         刷新后核对实际账目、差异和待确认项
  status REQUEST_ID
  schema [OPERATION|plan]
  write OPERATION   仅从标准输入接收一份授权后的 JSON，请先查询 schema
凭据 QIANJI_ACCOUNT、QIANJI_PASSWORD，解压码 BILL_ZIP_PASSWORD。切勿将密码写入参数。`;

const flag = { type: "boolean" } as const;
const value = { type: "string" } as const;
const many = { ...value, multiple: true } as const;
const range = { book: value, from: value, through: value };
const zip = { "password-env": value };

function numberArg(s?: string, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (s === undefined) return;
  const n = Number(s);
  if (!/^\d+$/.test(s) || n < min || n > max) throw new AppError("INVALID_INPUT", "整数参数超出范围");
  return n;
}

function amount(s?: string) {
  if (s === undefined) return;
  if (!/^\d+(\.\d{1,2})?$/.test(s) || !Number.isFinite(Number(s))) throw new AppError("INVALID_MONEY", "金额格式无效");
  return Number(s);
}

function pair(s: string) {
  const [key, val, extra] = s.split("=").map(v => v.trim());
  if (!key || !val || extra !== undefined) throw new AppError("INVALID_INPUT", "映射应为 片段=目标");
  return [key, val] as const;
}

export async function execute(argv: string[], engine: LedgerEngine, input = () => Bun.stdin.text()) {
  const [cmd, ...args] = argv;
  const options = <T extends ParseArgsOptionsConfig>(opts: T, min = 0, max = min) => {
    const result = parseArgs({ args, options: opts, strict: true, allowPositionals: true });
    if (result.positionals.length < min || result.positionals.length > max) {
      throw new AppError("INVALID_INPUT", "参数数量错误，请查阅 --help");
    }
    return result;
  };
  async function readJson(): Promise<unknown> {
    const raw = await input();
    try { return JSON.parse(raw); }
    catch { throw new AppError("INVALID_INPUT", "标准输入必须是一份合法 JSON"); }
  }
  switch (cmd) {
    case "sync":
      return engine.sync({ full: options({ full: flag }).values.full });
    case "context": {
      const { values: v } = options({ book: value, balances: flag, hidden: flag, refresh: flag });
      return engine.getContext({ bookId: v.book, includeBalances: v.balances, includeHidden: v.hidden, refresh: v.refresh });
    }
    case "bills": {
      const { values: v } = options({ ...range, keyword: value, type: many, category: value, asset: value, tag: many,
        "start-time": value, "end-time": value, min: value, max: value, sort: value, limit: value, offset: value, refresh: flag });
      const sort = v.sort;
      if (sort !== undefined && sort !== "timeDesc" && sort !== "timeAsc" && sort !== "moneyDesc" && sort !== "moneyAsc") {
        throw new AppError("INVALID_INPUT", "无效排序");
      }
      return engine.queryBills({
        bookId: v.book, startDate: v.from, endDate: v.through, startTime: numberArg(v["start-time"]),
        endTime: numberArg(v["end-time"]), remarkKeyword: v.keyword, types: v.type?.map(t => numberArg(t)!),
        assetId: v.asset, categoryId: v.category, tagIds: v.tag, minMoney: amount(v.min), maxMoney: amount(v.max),
        sort, limit: numberArg(v.limit, 1, 2000), offset: numberArg(v.offset), refresh: v.refresh,
      });
    }
    case "bill": {
      const { values: v, positionals: ids } = options({ refresh: flag, image: value }, 1, 100);
      if (ids.length === 1) return engine.getBill(ids[0], { refresh: v.refresh, imageIndex: numberArg(v.image, 1) });
      if (v.image !== undefined) throw new AppError("INVALID_INPUT", "看图只支持单笔账单");
      return engine.getBills(ids, { refresh: v.refresh });
    }
    case "reconcile": {
      const { values: v } = options({ ...range, ...zip, file: many, account: many, alias: many, save: flag });
      if (!v.book || !v.file?.length) throw new AppError("INVALID_INPUT", "需要 --book 和 --file");
      const accounts = v.account?.map(pair).map(([contains, id]) => ({ contains, assetId: normalizeAssetId(id, true) }));
      const aliases = v.alias?.map(pair).map(([source, target]) => ({ source, target }));
      const parsed = await Promise.all(v.file.map(f => parseStatementFile(f, { passwordEnv: v["password-env"] })));
      return reconcile(engine, parsed, {
        bookId: v.book,
        startTime: v.from === undefined ? undefined : parseDayBoundary(v.from, false),
        endTime: v.through === undefined ? undefined : parseDayBoundary(v.through, true),
      }, { accounts, aliases }, v.save);
    }
    case "review":
      return show(engine, options({}, 0, 1).positionals[0]);
    case "plan":
      return plan(engine, options({}, 1).positionals[0], await readJson());
    case "verify":
      return verify(engine, options({}, 1).positionals[0]);
    case "apply": {
      const { positionals, values } = options({ confirm: flag }, 1);
      return apply(engine, positionals[0], values.confirm === true);
    }
    case "status":
      return engine.getOperationStatus(options({}, 1).positionals[0]);
    case "write": {
      const op = options({}, 1).positionals[0];
      return write(engine, op, await readJson());
    }
    default:
      throw new AppError("INVALID_INPUT", "未知命令，请查阅 --help");
  }
}

export async function runCli(argv: string[]) {
  const [cmd, ...args] = argv;
  if (!cmd || ["--help", "-h", "help"].includes(cmd)) return console.log(HELP);
  if (cmd === "schema" && args.length <= 1) return console.log(JSON.stringify(args[0] === "plan" ? planSchema() : schema(args[0])));
  if (cmd === "parse") {
    const { values, positionals } = parseArgs({ args, options: zip, allowPositionals: true });
    if (positionals.length !== 1) throw new AppError("INVALID_INPUT", "请提供一个账单文件");
    return console.log(JSON.stringify(await parseStatementFile(positionals[0], { passwordEnv: values["password-env"] })));
  }
  const path = process.env.QIANJI_DB_PATH?.trim() || join(homedir(), ".local", "share", "qianji-bridge", "ledger.db");
  const store = new LedgerStore(path);
  try {
    console.log(JSON.stringify(await execute(argv, new LedgerEngine({ store }))));
  } finally {
    store.close();
  }
}

if (import.meta.main) {
  await runCli(process.argv.slice(2)).catch(error => {
    console.error(JSON.stringify({ error: toErrorPayload(error) }));
    process.exitCode = 1;
  });
}

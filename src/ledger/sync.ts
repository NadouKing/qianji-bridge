import { randomUUID } from "node:crypto";
import { AppError } from "../core/errors.ts";
import { normalizeBookId } from "../core/ids.ts";
import { QianjiClient, type PullPage, type SessionAuth } from "../core/protocol.ts";
import { toPublicAsset, toPublicBook, toPublicCategory, toPublicRepeatTask, toPublicTag } from "./mapper.ts";
import type { LedgerStore } from "./store.ts";

export const GLOBAL_BOOK_ID = "-1";
const MAX_SYNC_PAGES = 200;
const CATALOG_TTL_SECONDS = 3600;

export interface Credentials {
  account: string;
  password: string;
}

export interface EngineOptions {
  store: LedgerStore;
  client?: QianjiClient;
  credentials?: () => Credentials | null;
  now?: () => number;
}

export interface ContextOptions {
  bookId?: string;
  includeBalances?: boolean;
  includeHidden?: boolean;
  refresh?: boolean;
}

/** 仅只读请求可以续期后重试。写前同步和写后回读复用写入方已持有的锁。 */
export class LedgerSync {
  readonly store: LedgerStore;
  readonly client: QianjiClient;
  private readonly getCredentials: () => Credentials | null;
  readonly now: () => number;

  constructor(options: EngineOptions) {
    this.store = options.store;
    this.client = options.client ?? new QianjiClient({ now: options.now });
    this.getCredentials = options.credentials ?? defaultEnvCredentials;
    this.now = options.now ?? Date.now;
  }

  /** 增量或全量同步账单，并按需刷新目录。 */
  async sync(options: { full?: boolean; refreshCatalogs?: boolean } = {}): Promise<{
    syncedAt: number;
    totalBills: number;
    changesApplied: number;
    deletesApplied: number;
  }> {
    return this.store.exclusive(() => this.withSession(async (session) => {
      const result = await this.pullBills(session, options.full === true);
      if (options.refreshCatalogs !== false) {
        this.store.invalidateCatalog();
      }
      return result;
    }));
  }

  /** 一次读取账本、资产、分类、标签与周期任务目录。 */
  async getContext(options: ContextOptions = {}) {
    return this.withSession(async (session) => {
      const force = options.refresh === true;
      const includeHidden = options.includeHidden ?? false;
      const includeBalances = options.includeBalances ?? false;
      const [booksRaw, assetsRaw, tagsRaw, repeatRaw] = await Promise.all([
        this.loadCatalog("books", "", force, () => this.client.listBooks(session, true)),
        this.loadCatalog("assets", "", force, () => this.client.listAssets(session, true)),
        this.loadCatalog("tags", "", force, () => this.client.listTags(session, -1)),
        this.loadCatalog("repeat_tasks", "", force, () => this.client.listRepeatTasks(session)),
      ]);
      const books = booksRaw
        .map(toPublicBook)
        .filter((b) => includeHidden || b.visible);
      const targetBookId = options.bookId ? normalizeBookId(options.bookId) : (books[0]?.bookId ?? GLOBAL_BOOK_ID);
      const categoriesRaw = await this.loadCatalog(
        "categories",
        targetBookId,
        force,
        () => this.client.listCategories(session, targetBookId, -1),
      );
      const assets = assetsRaw
        .filter((a) => includeHidden || Number(a.status ?? 0) === 0)
        .map((a) => toPublicAsset(a, includeBalances));
      const tags = tagsRaw
        .map(toPublicTag)
        .filter((t) => includeHidden || t.status === 1);
      const syncState = this.store.getSyncState();
      return {
        uid: session.uid,
        syncedAt: syncState?.syncedAt ?? null,
        totalCachedBills: this.store.countBills(),
        books,
        activeBookId: targetBookId,
        assets,
        categories: categoriesRaw.map(toPublicCategory),
        tags,
        repeatTasks: repeatRaw.map(toPublicRepeatTask),
      };
    });
  }

  async ensureSynced(force: boolean): Promise<void> {
    if (!force && this.store.getSyncState() !== null) return;
    await this.sync({ full: false, refreshCatalogs: force });
  }

  async prepareWrite() {
    return this.withSession(async (auth) => {
      await this.pullBills(auth, false);
      return auth;
    });
  }

  async readBack(session: SessionAuth) {
    this.store.invalidateCatalog("assets");
    await this.withSession(async (auth) => {
      if (auth.uid !== session.uid) throw new AppError("ACCOUNT_CHANGED", "回读账号发生变化，请核实账目");
      await this.pullBills(auth, false);
    });
  }

  private async withSession<T>(fn: (session: SessionAuth) => Promise<T>): Promise<T> {
    let session = await this.ensureSession(false);
    try {
      return await fn(session);
    } catch (error) {
      if (error instanceof AppError && error.code === "QIANJI_TOKEN_INVALID") {
        session = await this.ensureSession(true);
        return await fn(session);
      }
      throw error;
    }
  }

  private async ensureSession(forceLogin: boolean): Promise<SessionAuth> {
    const existing = this.store.getSession();
    if (!forceLogin && existing) {
      return { uid: existing.uid, utoken: existing.utoken, devid: existing.devid };
    }
    const creds = this.getCredentials();
    if (!creds) {
      throw new AppError("QIANJI_NOT_CONFIGURED", "请先设置环境变量 QIANJI_ACCOUNT 与 QIANJI_PASSWORD");
    }
    const devid = existing?.devid || randomUUID();
    const login = await this.client.login(creds.account, creds.password, devid);
    const nowSec = Math.floor(this.now() / 1000);
    const saved = this.store.saveSession({
      uid: login.uid,
      utoken: login.utoken,
      devid,
      baseCurrency: existing?.baseCurrency ?? "CNY",
      userJson: JSON.stringify(login.user),
      updatedAt: nowSec,
    });
    if (!saved) throw new AppError("ACCOUNT_CHANGED", "该数据库已绑定其他钱迹账号，请为新账号使用独立数据库");
    return { uid: login.uid, utoken: login.utoken, devid };
  }

  private async pullBills(session: SessionAuth, full: boolean) {
    const initialLasttimes = full ? undefined : this.store.getSyncState()?.lasttimes;
    let bookid = GLOBAL_BOOK_ID;
    let pageoffset = 0;
    let pagesign = "";
    let finalLasttimes: unknown;
    const seenCursors = new Set<string>();
    const pages: PullPage[] = [];

    while (true) {
      const page = await this.client.pullBills(session, {
        bookid,
        pageoffset,
        pagesign,
        lasttimes: initialLasttimes,
      });
      pages.push(page);
      finalLasttimes = page.lasttimes;
      if (page.hasmore === 0) break;
      if (pages.length >= MAX_SYNC_PAGES) {
        throw new AppError("SYNC_PAGE_LIMIT_EXCEEDED", `同步超过 ${MAX_SYNC_PAGES} 页上限`);
      }
      const cursor = `${page.bookid}:${page.pageoffset}:${page.pagesign}`;
      if (seenCursors.has(cursor)) throw new AppError("SYNC_CURSOR_INVALID", "钱迹同步游标停滞");
      seenCursors.add(cursor);
      bookid = page.bookid;
      pageoffset = page.pageoffset;
      pagesign = page.pagesign;
    }

    if (finalLasttimes === undefined) {
      throw new AppError("SYNC_CURSOR_INVALID", "钱迹同步响应缺少 lasttimes");
    }

    const changes = pages.flatMap((p) => p.changes);
    const deletes = [...new Set(pages.flatMap((p) => p.deletes))];
    const syncedAt = Math.floor(this.now() / 1000);
    this.store.applySyncBatch({
      changes,
      deletes,
      lasttimes: finalLasttimes,
      syncedAt,
      replaceAll: full,
    });
    return {
      syncedAt,
      totalBills: this.store.countBills(),
      changesApplied: changes.length,
      deletesApplied: deletes.length,
    };
  }

  async loadCatalog(
    kind: string,
    scope: string,
    force: boolean,
    fetchFn: () => Promise<Record<string, unknown>[]>,
  ): Promise<Record<string, unknown>[]> {
    const nowSec = Math.floor(this.now() / 1000);
    const cached = this.store.getCatalog(kind, scope);
    if (!force && cached && nowSec - cached.updatedAt < CATALOG_TTL_SECONDS) {
      return cached.data;
    }
    const fresh = await fetchFn();
    this.store.setCatalog(kind, scope, fresh, nowSec);
    return fresh;
  }
}

function defaultEnvCredentials(): Credentials | null {
  const account = process.env.QIANJI_ACCOUNT?.trim();
  const password = process.env.QIANJI_PASSWORD;
  if (!account || !password) return null;
  return { account, password };
}

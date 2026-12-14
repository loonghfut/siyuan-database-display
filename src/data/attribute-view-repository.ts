import { Constants, fetchSyncPost, IWebSocketData } from "siyuan";
import {
    AttributeViewField,
    AttributeViewSearchItem,
    AttributeViewTable,
    AttributeViewWriteValue,
    RelationCandidatesPage
} from "@/core/types";

interface CacheEntry<T> {
    value: T;
    expiresAt: number;
    accessedAt: number;
}

const MAX_CACHE_ENTRIES = 512;
// keys 缓存有效期。数据变更会经 websocket 广播（transactions / refreshAttributeView）
// 触发受影响块的强制刷新，因此周期自动刷新（≥5s）可以放心命中缓存，
// 避免每轮对每个可见块重复请求内核。
const KEYS_TTL_MS = 30_000;

export interface AttributeViewSearchOptions {
    /** 当前数据库，用于结果里的"当前数据库"标记。 */
    avID?: string;
    blockID?: string;
    /** 是否附带匹配的视图，原生「添加到数据库」面板会开启。 */
    includeViewMatches?: boolean;
}

export interface AddBlocksToDatabaseParams {
    avID: string;
    /** 选中具体视图时传入，按视图默认列模板填充新行。 */
    viewID?: string;
    blockIDs: string[];
    /** 数据库所在的块（dbBlockID），用于定位目标数据库。 */
    databaseBlockID?: string;
}

export class AttributeViewRepository {
    private readonly cache = new Map<string, CacheEntry<unknown>>();
    private readonly pending = new Map<string, Promise<unknown>>();
    // avID → 使用该属性视图的块集合，用于写入后精确失效对应的 keys 缓存
    private readonly blocksByAttributeView = new Map<string, Set<string>>();
    // 失效纪元：任何缓存失效时递增。写入前发起的旧请求完成时据此跳过回填，
    // 避免把写前数据重新写进缓存（在 TTL 内持续读到旧值）。
    private invalidationEpoch = 0;

    async getKeys(blockId: string, force = false): Promise<AttributeViewTable[]> {
        if (!blockId) return [];
        return this.getCached(`keys:${blockId}`, KEYS_TTL_MS, force,
            async () => {
                // 插件只在自动渲染时读字段，让内核按自动刷新策略处理 HTTP 模板。
                const tables = await this.post<(AttributeViewTable | null)[] | null>(
                    "getAttributeViewKeys", { id: blockId, automaticRefresh: true });
                return (tables ?? []).filter((table): table is AttributeViewTable => !!table);
            }, tables => this.indexBlockKeys(blockId, tables));
    }

    /**
     * 数据库的字段列表：按 avID 直接查询，不依赖任何使用该库的块。
     * 供设置面板「按数据库」列出现有字段，避免手工输入字段名。
     */
    async getFields(avID: string): Promise<AttributeViewField[]> {
        if (!avID) return [];
        return this.getCached(`fields:${avID}`, KEYS_TTL_MS, false,
            async () => (await this.post<AttributeViewField[] | null>("getAttributeViewKeysByAvID", { avID }) ?? []).filter(Boolean));
    }

    async getItemId(avID: string, blockID: string): Promise<string | undefined> {
        if (!avID || !blockID) return undefined;
        const result = await this.getCached(`item:${avID}:${blockID}`, 15000, false, async () => {
            const mapping = await this.post<Record<string, string>>("getAttributeViewItemIDsByBoundIDs", { avID, blockIDs: [blockID] });
            return mapping?.[blockID];
        });
        return result || undefined;
    }

    async setValue(avID: string, keyID: string, itemID: string, value: AttributeViewWriteValue): Promise<void> {
        await this.post("setAttributeViewBlockAttr", { avID, keyID, itemID, value });
        this.invalidateAttributeView(avID);
    }

    async updateTemplate(avID: string, keyID: string, template: string): Promise<void> {
        const response = await fetchSyncPost("/api/transactions", {
            reqId: Date.now(),
            session: Constants.SIYUAN_APPID,
            app: Constants.SIYUAN_APPID,
            transactions: [{
                doOperations: [{
                    action: "updateAttrViewColTemplate",
                    id: keyID,
                    avID,
                    data: template,
                    type: "template"
                }]
            }]
        }) as IWebSocketData;
        if (response.code !== 0) throw new Error(response.msg || "Template update failed");
        this.invalidateAttributeView(avID);
    }

    /**
     * 修改 select/mSelect 列的某个选项颜色（作用于整列，影响所有行）。
     * 颜色为思源调色板索引 1-14 或空字符串。
     */
    async updateSelectOptionColor(avID: string, keyID: string, optionName: string, oldColor: string,
                                  newColor: string, description = ""): Promise<void> {
        const response = await fetchSyncPost("/api/transactions", {
            reqId: Date.now(),
            session: Constants.SIYUAN_APPID,
            app: Constants.SIYUAN_APPID,
            transactions: [{
                doOperations: [{
                    action: "updateAttrViewColOption",
                    id: keyID,
                    avID,
                    data: {
                        oldName: optionName,
                        newName: optionName,
                        oldColor,
                        newColor,
                        newDesc: description
                    }
                }]
            }]
        }) as IWebSocketData;
        if (response.code !== 0) throw new Error(response.msg || "Select option color update failed");
        this.invalidateAttributeView(avID);
    }

    async getRelationCandidates(
        avID: string,
        keyID: string,
        keyword: string,
        selectedBlockIDs: string[],
        page = 1,
        pageSize = 16
    ): Promise<RelationCandidatesPage> {
        return this.post<RelationCandidatesPage>("getAttributeViewRelationCandidates", {
            avID,
            keyID,
            keyword,
            page,
            pageSize,
            selectedBlockIDs
        });
    }

    /** 搜索数据库；includeViewMatches 为真时结果附带匹配的视图（与原生"添加到数据库"面板一致）。 */
    async searchAttributeView(keyword: string, options: AttributeViewSearchOptions = {}): Promise<AttributeViewSearchItem[]> {
        const response = await this.post<{ results?: AttributeViewSearchItem[] }>("searchAttributeView", {
            keyword,
            avID: options.avID || "",
            blockID: options.blockID || "",
            includeViewMatches: options.includeViewMatches ?? false
        });
        return response?.results || [];
    }

    /**
     * 把块加入数据库，走公开端点 /api/av/addAttributeViewBlocks
     * （kernel/api/router.go:600）。内核负责在属性视图里建行、给块绑定
     * custom-avs 并广播刷新，等同于原生「添加到数据库」。
     *
     * itemID 交给内核生成；块已在库中时内核会按重复绑定处理。
     */
    async addBlocksToDatabase(params: AddBlocksToDatabaseParams): Promise<void> {
        const { avID, viewID, blockIDs, databaseBlockID } = params;
        if (!avID || blockIDs.length === 0) return;
        await this.post("addAttributeViewBlocks", {
            avID,
            blockID: databaseBlockID,
            viewID,
            srcs: blockIDs.map(id => ({ id, isDetached: false })),
            // 选中具体视图时按视图的默认列模板填充，否则不填充
            ignoreDefaultFill: viewID ? false : true
        });
    }

    // 关闭或锁定笔记本时，行 ID 和关联字段可能跨块共享，不能只清理当前文档。
    clear(): void {
        this.invalidationEpoch++;
        this.pending.clear();
        this.cache.clear();
        this.blocksByAttributeView.clear();
    }

    invalidateBlock(blockId: string): void {
        this.invalidationEpoch++;
        this.dropPending(`keys:${blockId}`);
        this.dropCacheKey(`keys:${blockId}`);
        this.forgetBlock(blockId);
    }

    /**
     * 写入后失效该属性视图相关缓存：仅清掉已知使用该视图的块的 keys 缓存
     * 与该视图的 item 映射缓存，不影响其他属性视图（避免全清导致的请求放大）。
     */
    invalidateAttributeView(avID: string): void {
        this.invalidationEpoch++;
        for (const blockId of this.blocksByAttributeView.get(avID) || []) {
            this.dropPending(`keys:${blockId}`);
            this.dropCacheKey(`keys:${blockId}`);
        }
        this.blocksByAttributeView.delete(avID);
        // 增删列、改列名都会让「按数据库」面板里的字段列表失效
        this.dropPending(`fields:${avID}`);
        this.dropCacheKey(`fields:${avID}`);
        for (const key of [...this.cache.keys(), ...this.pending.keys()]) {
            if (key.startsWith(`item:${avID}:`)) {
                this.dropCacheKey(key);
                this.dropPending(key);
            }
        }
    }

    /** 维护 avID → 块的反向索引，同步剔除块已不再使用的属性视图。 */
    private indexBlockKeys(blockId: string, tables: AttributeViewTable[]): void {
        const avIDs = new Set(tables.map(table => table.avID).filter(Boolean));
        for (const [avID, blocks] of this.blocksByAttributeView) {
            if (avIDs.has(avID)) continue;
            blocks.delete(blockId);
            if (!blocks.size) this.blocksByAttributeView.delete(avID);
        }
        for (const avID of avIDs) {
            const blocks = this.blocksByAttributeView.get(avID) || new Set<string>();
            blocks.add(blockId);
            this.blocksByAttributeView.set(avID, blocks);
        }
    }

    private forgetBlock(blockId: string): void {
        for (const [avID, blocks] of this.blocksByAttributeView) {
            if (!blocks.delete(blockId)) continue;
            if (!blocks.size) this.blocksByAttributeView.delete(avID);
        }
    }

    private async getCached<T>(key: string, ttl: number, force: boolean, load: () => Promise<T>,
                               onCached?: (value: T) => void): Promise<T> {
        const now = Date.now();
        const cached = this.cache.get(key) as CacheEntry<T> | undefined;
        if (!force && cached && cached.expiresAt > now) {
            cached.accessedAt = now;
            return cached.value;
        }
        const existing = this.pending.get(key) as Promise<T> | undefined;
        if (existing) return existing;
        // 请求发起后若发生过缓存失效（写入），完成时不再回填缓存，
        // 由失效后的新请求取到写后数据。
        const epoch = this.invalidationEpoch;
        const request = load().then(value => {
            if (epoch === this.invalidationEpoch) {
                this.pruneCache();
                const timestamp = Date.now();
                this.cache.set(key, { value, expiresAt: timestamp + ttl, accessedAt: timestamp });
                onCached?.(value);
            }
            return value;
        }).finally(() => {
            // 失效清理可能已把本 key 的 pending 换成新请求，只移除仍属于自己的条目
            if (this.pending.get(key) === request) this.pending.delete(key);
        });
        this.pending.set(key, request);
        return request;
    }

    /** 移除在途请求登记：失效后新调用应发起新请求，而不是加入写前的旧在途请求。 */
    private dropPending(key: string): void {
        this.pending.delete(key);
    }

    private pruneCache(): void {
        const now = Date.now();
        for (const [key, entry] of this.cache) {
            if (entry.expiresAt <= now) this.dropCacheKey(key);
        }
        while (this.cache.size >= MAX_CACHE_ENTRIES) {
            let leastRecentlyUsedKey: string | undefined;
            let leastRecentlyUsedAt = Number.POSITIVE_INFINITY;
            for (const [key, entry] of this.cache) {
                if (entry.accessedAt < leastRecentlyUsedAt) {
                    leastRecentlyUsedAt = entry.accessedAt;
                    leastRecentlyUsedKey = key;
                }
            }
            if (!leastRecentlyUsedKey) break;
            this.dropCacheKey(leastRecentlyUsedKey);
        }
    }

    /** 删除缓存条目时同步清理反向索引，避免长会话中索引随淘汰条目累积。 */
    private dropCacheKey(key: string): void {
        this.cache.delete(key);
        if (key.startsWith("keys:")) this.forgetBlock(key.slice("keys:".length));
    }

    private async post<T>(endpoint: string, data: unknown): Promise<T> {
        // 显式声明为 string：动态拼接的模板串类型（`/api/av/${string}`）不匹配
        // fetchSyncPost 的任何重载，只有普通 string 才走宽松的旧版分支
        const url: string = `/api/av/${endpoint}`;
        const response = await fetchSyncPost(url, data) as IWebSocketData;
        if (response.code !== 0) throw new Error(response.msg || `Attribute view request failed: ${endpoint}`);
        return response.data as T;
    }
}

/**
 * 全局共享的仓储实例：显示控制器与各编辑器共用同一缓存，
 * 写入后的缓存失效对所有调用方生效。
 */
export const attributeViewRepository = new AttributeViewRepository();

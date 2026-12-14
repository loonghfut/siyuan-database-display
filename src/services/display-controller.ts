import { DisplayConfig } from "@/config/display-config";
import type { App } from "siyuan";
import { getCurrentDocumentId, getVisibleAttributeBlockParents } from "@/data/block-context";
import { attributeViewRepository, AttributeViewRepository } from "@/data/attribute-view-repository";
import { extractDisplayItems } from "@/domain/content-extractor";
import { clearRichTextPreviewCache } from "@/domain/rich-text";
import { reconcileBlockDatabaseBinding } from "@/domain/block-av-badge";
import { closeInlineEdit, enableInlineEdit } from "@/inline-edit";
import { toErrorMessage } from "@/libs/error-utils";
import { notify } from "@/libs/notify";
import { openAmapLink } from "@/libs/map-links";
import { AttributeViewTable, DisplayItem, DisplayNavigationTarget, isInlineEditableField } from "@/core/types";
import { AttributeRenderer, RenderContext } from "@/ui/attribute-renderer";
import { ContentPopover } from "@/ui/content-popover";
import { closeLocationMaps, showLocationMap } from "@/ui/location-map";
import { openChipMenu } from "@/ui/chip-menu";
import { t } from "@/i18n";
import { PRO_FEATURE_KEYS, ProFeature, requiredFeaturesForField } from "@/licensing";
import { RefreshScheduler } from "./refresh-scheduler";
import { AttributeViewUpdateSignal } from "./attribute-view-update-signal";
import { DISPLAY_CONTAINER_SELECTOR, EditorObserver, findInvalidDisplayContainerParents } from "./editor-observer";

// 刷新请求的去抖窗口（毫秒）
const REFRESH_DEBOUNCE_MS = 20;
// 先用最近的属性恢复显示，等连续编辑结束后再统一核对。
const QUIET_REFRESH_DELAY = 300;

export interface DisplayControllerOptions {
    /** 构造 Protyle 编辑器实例需要，由插件的 this.app 透传给文本字段的编辑面板。 */
    app: App;
    getConfig: () => DisplayConfig;
    isFeatureEnabled: (feature: ProFeature) => boolean;
    openBlock: (blockId: string, openInSplit: boolean) => void;
    openAsset: (path: string, openInSplit: boolean) => void;
    hideField: (fieldName: string, avID?: string) => void;
}

export class DisplayController {
    private readonly repository: AttributeViewRepository = attributeViewRepository;
    private readonly renderer = new AttributeRenderer();
    private readonly popover: ContentPopover;
    private readonly scheduler: RefreshScheduler;
    private readonly editorObserver: EditorObserver;
    private documentId = "";
    // 文档切换序号：快速连续切换时丢弃慢响应的旧结果，避免覆盖新文档 ID
    private switchVersion = 0;
    private readonly visibleBlockIdsByAttributeViewId = new Map<string, Set<string>>();
    private lastRenderState = new Map<string, { items: DisplayItem[]; config: DisplayConfig; canInlineEdit: boolean }>();
    // 受信块 ID：来自观察到的 DOM 绑定变化或插件自身的添加动作，一定是真实块 ID。
    // ws 信号里的 id 混有行/单元格等非块 ID（现在靠可见块过滤丢弃），不能走
    // DOM 兜底查找，因此两类来源分开登记。
    private readonly pendingTrustedBlockIds = new Set<string>();
    // 编辑中同 ID 的替换块可能暂时没有 custom-avs，保留到静默刷新再按 ID 核对。
    private readonly pendingRecoveryIds = new Set<string>();
    private disposed = false;

    constructor(private readonly options: DisplayControllerOptions) {
        this.popover = new ContentPopover({
            onNavigate: (target, openInSplit) => this.navigate(target, openInSplit),
            onEditAsset: (item, element) => this.editAsset(item, element)
        });
        this.scheduler = new RefreshScheduler(request => this.performRefresh(request.force, request.blockIds), {
            debounceMs: REFRESH_DEBOUNCE_MS,
            quietDelayMs: QUIET_REFRESH_DELAY
        });
        this.editorObserver = new EditorObserver({
            clearInvalidContainers: (containers, invalidParents) => this.clearInvalidDisplayContainers(containers, invalidParents),
            restoreLostContainers: (lostBlockIds, newBlockElements) => this.restoreLostContainers(lostBlockIds, newBlockElements),
            scheduleRefresh: (force, blockIds, options) => this.scheduleRefresh(force, blockIds, options),
            scheduleQuietRefresh: () => this.scheduler.scheduleQuiet()
        });
        // 自动补充观察始终启用，构造完成后立即挂载
        this.editorObserver.rebuild();
    }

    async switchDocument(detail: unknown): Promise<void> {
        const version = ++this.switchVersion;
        let documentId: string;
        try {
            documentId = await getCurrentDocumentId(detail);
        } catch (error) {
            // fetchSyncPost 在内核不可达时会 reject；保留旧文档 ID，避免未处理 rejection
            console.warn("[DatabaseDisplay] Failed to resolve document id", error);
            return;
        }
        if (!documentId || this.disposed || version !== this.switchVersion) return;
        this.documentId = documentId;
        this.scheduleRefresh(true);
    }

    scheduleRefresh(force = false, blockIds?: ReadonlySet<string>, options?: { trusted?: boolean }): void {
        if (options?.trusted && blockIds) blockIds.forEach(blockId => this.pendingTrustedBlockIds.add(blockId));
        this.scheduler.schedule(force, blockIds);
    }

    private async performRefresh(force: boolean, targetBlockIds?: ReadonlySet<string>): Promise<void> {
        if (this.disposed || !this.documentId) return;
        // 即使关闭了自动补充观察，也要在手动/定时刷新时清掉复制遗留的展示 DOM。
        this.clearInvalidDisplayContainers(document.querySelectorAll<HTMLElement>(DISPLAY_CONTAINER_SELECTOR));
        const version = this.scheduler.beginCycle();
        const documentId = this.documentId;
        const isFullRefresh = targetBlockIds === undefined;
        // 绑定标记可能被编辑事务回滚，已知的块按 ID 定位，避免漏掉缺少标记的分屏副本。
        const trustedBlockIds = this.takeTrustedBlockIds();
        if (isFullRefresh) {
            this.pendingRecoveryIds.forEach(id => trustedBlockIds.add(id));
            this.pendingRecoveryIds.clear();
        }
        const blockParents = getVisibleAttributeBlockParents(targetBlockIds, trustedBlockIds);
        const refreshDocument = isFullRefresh || targetBlockIds!.has(documentId);
        const refreshedBlockIds = new Set(blockParents.keys());
        if (refreshDocument) refreshedBlockIds.add(documentId);
        if (isFullRefresh) {
            // 请求返回前仍可能发生下一次编辑，保留可见块的上一帧数据。
            for (const blockId of this.lastRenderState.keys()) {
                if (!refreshedBlockIds.has(blockId)) this.forgetBlockRenderState(blockId);
            }
        }
        let config: DisplayConfig;
        let enabledFeatures: ReadonlySet<ProFeature>;
        try {
            config = this.options.getConfig();
            enabledFeatures = new Set(PRO_FEATURE_KEYS.filter(feature => this.options.isFeatureEnabled(feature)));
            // List layouts are a Pro feature. Keep stored settings intact, but
            // render them as inline for users without the feature.
            if (!enabledFeatures.has("list-layout") && config.layout !== "inline") {
                config = { ...config, layout: "inline" };
            }
        } catch (error) {
            console.warn("[DatabaseDisplay] Failed to read display configuration", error);
            return;
        }
        if (force) {
            refreshedBlockIds.forEach(blockId => this.repository.invalidateBlock(blockId));
        } else {
            // 标记消失也可能是真正解绑。缺少标记时必须向内核确认，禁止用旧缓存补写。
            for (const id of trustedBlockIds) {
                if (blockParents.get(id)?.some(parent => !parent.getAttribute("custom-avs"))) {
                    this.repository.invalidateBlock(id);
                }
            }
        }
        await Promise.all([
            refreshDocument ? this.renderDocument(documentId, version, config, enabledFeatures) : Promise.resolve(),
            this.renderBlocks(blockParents, version, config, enabledFeatures)
        ]);
    }

    /**
     * websocket 变更刷新入口：仅当变更与当前可见内容相关时才强制刷新。
     *
     * 相关性有两路依据：
     * 1. 信号直接指明的块 ID（insertAttrViewBlock 的 srcs 等）——刚加入数据库的块
     *    还没有渲染记录，不在 visibleBlockIdsByAttributeViewId 内，只有这条路能把
     *    刷新定向到它，否则就会出现"块加入数据库后属性不显示"；
     * 2. 属性视图 → 可见块映射——覆盖已有块的属性值变化。
     *
     * 两路都没有命中时无法判定相关性，退化为全量刷新。
     */
    handleAttributeViewUpdate(signal: AttributeViewUpdateSignal): void {
        if (this.disposed || !this.documentId) return;
        const affectedBlockIds = new Set<string>(signal.blockIds);
        if (signal.attributeViewIds.length === 0 && affectedBlockIds.size === 0) {
            this.scheduleRefresh(true);
            return;
        }
        for (const attributeViewId of signal.attributeViewIds) {
            const blockIds = this.visibleBlockIdsByAttributeViewId.get(attributeViewId);
            if (blockIds?.size) {
                blockIds.forEach(blockId => affectedBlockIds.add(blockId));
                continue;
            }
            // 该属性视图尚未在当前文档渲染过：可能是新绑定（块 ID 已由事务指明、
            // 已纳入 affectedBlockIds），也可能与本文无关。无法判定时宁可多刷不可漏刷。
            if (affectedBlockIds.size === 0) {
                this.scheduleRefresh(true);
                return;
            }
        }
        this.scheduleRefresh(true, affectedBlockIds);
    }

    /** 思源锁定加密笔记本时也会发出 closeBox，旧请求不能再恢复锁定前的内容。 */
    handleNotebookClosed(notebookId?: string): void {
        if (this.disposed) return;
        this.scheduler.beginCycle();
        this.pendingTrustedBlockIds.clear();
        this.clearDisplayState(notebookId);
        this.scheduleRefresh(true);
    }

    private clearDisplayState(notebookId?: string): void {
        this.pendingRecoveryIds.clear();
        this.repository.clear();
        clearRichTextPreviewCache();
        this.visibleBlockIdsByAttributeViewId.clear();
        this.lastRenderState.clear();
        closeInlineEdit(notebookId);
        closeLocationMaps(notebookId);
        this.popover.dispose();
        for (const container of document.querySelectorAll<HTMLElement>(DISPLAY_CONTAINER_SELECTOR)) {
            const owner = container.closest<HTMLElement>("[data-notebook-id]")?.dataset.notebookId;
            if (notebookId && owner && owner !== notebookId) continue;
            const parent = container.parentElement?.parentElement;
            if (parent && container.parentElement?.classList.contains("protyle-attr")) this.renderer.clear(parent);
            else container.remove();
        }
    }

    dispose(): void {
        this.disposed = true;
        this.pendingTrustedBlockIds.clear();
        this.scheduler.dispose();
        this.editorObserver.dispose();
        this.clearDisplayState();
        this.renderer.dispose();
    }

    private async renderDocument(blockId: string, version: number, config: DisplayConfig, enabledFeatures: ReadonlySet<ProFeature>): Promise<void> {
        const parents = [...document.querySelectorAll<HTMLElement>(".protyle-title[data-node-id]")]
            .filter(element => element.dataset.nodeId === blockId && !element.classList.contains("fn__none"));
        await this.render(blockId, parents, "document", version, config, enabledFeatures);
    }

    private async renderBlocks(parentsByBlockId: Map<string, HTMLElement[]>, version: number, config: DisplayConfig, enabledFeatures: ReadonlySet<ProFeature>): Promise<void> {
        const tasks = [...parentsByBlockId].map(([blockId, parents]) => async () => {
            await this.render(blockId, parents, "block", version, config, enabledFeatures);
        });
        await this.runWithConcurrency(tasks, 4);
    }

    private async render(blockId: string, parents: HTMLElement[], scope: "document" | "block", version: number, config: DisplayConfig, enabledFeatures: ReadonlySet<ProFeature>): Promise<void> {
        if (!blockId || parents.length === 0 || !this.scheduler.isCurrent(version)) return;
        try {
            const bindings = parents.map(parent => parent.getAttribute("custom-avs"));
            const tables = await this.repository.getKeys(blockId);
            if (!this.scheduler.isCurrent(version)) return;
            // 缺标记的块还没有展示容器，再次被替换不会触发容器丢失通知。
            if (scope === "block" && parents.some((parent, index) => !bindings[index] && !parent.isConnected)) {
                this.pendingRecoveryIds.add(blockId);
                this.scheduler.scheduleQuiet();
            }
            // 请求期间可能已换块或解绑，交给对应的 DOM 变更刷新，避免旧响应补回旧绑定。
            const liveParents = parents.filter((parent, index) => parent.isConnected &&
                parent.dataset.nodeId === blockId && parent.getAttribute("custom-avs") === bindings[index]);
            if (!liveParents.length) return;
            if (scope === "block" && !tables.length) {
                liveParents.forEach(parent => this.renderer.clear(parent));
                this.forgetBlockRenderState(blockId);
                return;
            }
            this.reindexBlockAttributeViews(blockId, tables);
            // 按内核数据对账绑定标记：内核更新块 200ms 后的过期属性补发会把
            // custom-avs/角标回滚到绑定前，块一旦在 DOM 上丢失 custom-avs 就会被
            // 后续刷新（按可见绑定块过滤）永久排除，必须在这里补回。
            // 文档标题会被对账函数跳过（标题角标由思源标题组件单独维护）。
            reconcileBlockDatabaseBinding(
                liveParents,
                tables.filter(table => table.avID).map(table => ({ avID: table.avID, name: table.avName }))
            );
            liveParents.forEach(parent => this.editorObserver.rememberBinding(parent));
            const fields = scope === "document" ? config.documentFields : config.blockFields;
            const visibleFields = fields.filter(type =>
                requiredFeaturesForField(type).every(feature => enabledFeatures.has(feature))
            );
            const items = extractDisplayItems(tables, visibleFields, config, blockId);
            const canInlineEdit = enabledFeatures.has("inline-edit");
            liveParents.forEach(parent => this.renderer.render(parent, items, this.createRenderContext(blockId, config, canInlineEdit)));
            // 保存最近一次渲染结果：块被思源替换时，同一帧内用它快速恢复显示
            this.lastRenderState.set(blockId, { items, config, canInlineEdit });
        } catch (error) {
            console.warn("[DatabaseDisplay] Failed to render attribute values", error);
        }
    }

    private createRenderContext(blockId: string, config: DisplayConfig, canInlineEdit: boolean): RenderContext {
        return {
            blockId,
            config,
            canInlineEdit,
            onEdit: (item, element) => this.edit(blockId, item, element),
            onInlineEditLocked: () => notify(t("common.inlineEditRequiresPro"), 3000, "info"),
            onNavigate: (target, event) => this.navigate(target, event.ctrlKey || event.metaKey),
            onOpenLocation: (item, element) => this.openLocation(item, element),
            onShowRollupSources: (item, element) => this.popover.showRollupSources(item, element),
            onPreviewAsset: (item, element) => this.popover.showAssetPreview(item, element, this.options.isFeatureEnabled("inline-edit")),
            onContextMenu: (item, element, event) => this.openChipMenu(item, element, event)
        };
    }

    /**
     * 一帧内快速恢复：容器随旧 DOM 消失后，用最近一次渲染的数据同步恢复到新块，
     * 避免"消失-恢复"闪烁。仅在 observer 微任务回调中调用（此时思源的回放已完成、
     * 新块已就位），不发起任何网络请求，也不做整篇文档查询。
     *
     * 只向文档标题或仍有 custom-avs 的普通块同步恢复。缺标记的替换块先记住 ID，
     * 等输入静默后再核对绑定，避免把真正解绑的属性重新显示出来。
     */
    private restoreLostContainers(lostBlockIds: Set<string>, newBlockElements: Map<string, HTMLElement[]>): void {
        for (const blockId of lostBlockIds) {
            const state = this.lastRenderState.get(blockId);
            if (!state?.items.length) continue;
            const parents = (newBlockElements.get(blockId) || []).filter(parent => parent.isConnected);
            if (!parents.length && blockId !== this.documentId) this.pendingRecoveryIds.add(blockId);
            const context = this.createRenderContext(blockId, state.config, state.canInlineEdit);
            for (const parent of parents) {
                if (parent.classList.contains("protyle-title") || parent.getAttribute("custom-avs")) {
                    this.renderer.render(parent, state.items, context);
                } else {
                    this.pendingRecoveryIds.add(blockId);
                }
            }
        }
    }

    /** Removes copied or stale display containers and returns valid hosts to re-render. */
    private clearInvalidDisplayContainers(
        containers: Iterable<HTMLElement>,
        invalidParents = findInvalidDisplayContainerParents(containers)
    ): Set<string> {
        const repairBlockIds = new Set<string>();
        for (const [parent, needsRefresh] of invalidParents) {
            const blockId = parent.dataset.nodeId;
            this.renderer.clear(parent);
            if (needsRefresh && blockId) repairBlockIds.add(blockId);
        }
        return repairBlockIds;
    }

    /**
     * 以内核返回的绑定为准重建「属性视图 → 可见块」映射。定向刷新不再预先遗忘
     * 映射与渲染状态（restoreLostContainers 的一帧内恢复要靠渲染留底），旧映射
     * 保留到新数据落地，期间被 ws 信号多命中一次只是多刷一轮，无害。
     */
    private reindexBlockAttributeViews(blockId: string, tables: AttributeViewTable[]): void {
        const currentAvIds = new Set<string>();
        for (const table of tables) {
            if (!table.avID) continue;
            currentAvIds.add(table.avID);
            const blockIds = this.visibleBlockIdsByAttributeViewId.get(table.avID) || new Set<string>();
            blockIds.add(blockId);
            this.visibleBlockIdsByAttributeViewId.set(table.avID, blockIds);
        }
        for (const [attributeViewId, blockIds] of this.visibleBlockIdsByAttributeViewId) {
            if (currentAvIds.has(attributeViewId)) continue;
            if (!blockIds.delete(blockId)) continue;
            if (blockIds.size === 0) this.visibleBlockIdsByAttributeViewId.delete(attributeViewId);
        }
    }

    /** 块不再可见或内核确认已解绑时清理渲染状态。 */
    private forgetBlockRenderState(blockId: string): void {
        this.pendingRecoveryIds.delete(blockId);
        this.lastRenderState.delete(blockId);
        for (const [attributeViewId, blockIds] of this.visibleBlockIdsByAttributeViewId) {
            if (!blockIds.delete(blockId)) continue;
            if (blockIds.size === 0) this.visibleBlockIdsByAttributeViewId.delete(attributeViewId);
        }
    }

    private openChipMenu(item: DisplayItem, element: HTMLElement, event: MouseEvent): void {
        openChipMenu(item, event, {
            canEdit: this.canEditItem(item),
            onEdit: () => this.edit(this.blockIdFor(element), item, element),
            onHideField: (target, currentDbOnly) =>
                this.options.hideField(target.keyName, currentDbOnly ? target.avID : undefined),
            onNavigate: target => this.navigate(target, true),
            onOpenLocation: target => this.openLocation(target, element)
        });
    }

    private blockIdFor(element: HTMLElement): string {
        return element.closest<HTMLElement>("[data-node-id]")?.dataset.nodeId || this.documentId;
    }

    private edit(blockId: string, item: DisplayItem, element: HTMLElement): void {
        if (!this.canEditItem(item)) return;
        void this.openEditor(blockId, item, element);
    }

    /**
     * 位置字段 chip 点击：打开应用内地图。地图对话框集预览与编辑于一体，
     * 编辑能力与行内编辑共用同一授权（inline-edit Pro 特性），无授权时仅预览 + 外链。
     * 没有坐标的位置字段同样可点开，在地图上选点补录。
     */
    private openLocation(item: DisplayItem, element: HTMLElement): void {
        const target = item.navigation;
        if (target?.kind !== "map") return;
        const blockId = this.blockIdFor(element);
        const config = this.options.getConfig();
        const hasCoordinates = typeof target.latitude === "number" && typeof target.longitude === "number";
        showLocationMap({
            notebookId: element.closest<HTMLElement>("[data-notebook-id]")?.dataset.notebookId,
            latitude: hasCoordinates ? target.latitude : undefined,
            longitude: hasCoordinates ? target.longitude : undefined,
            name: target.name,
            editable: Boolean(blockId) && this.canEditItem(item, true),
            amapApiKey: config.amapApiKey,
            onSave: value => {
                void this.saveLocation(item, blockId, value);
            }
        });
    }

    private async saveLocation(item: DisplayItem, blockId: string, value: { name: string; latitude: number; longitude: number }): Promise<void> {
        try {
            const itemID = await this.repository.getItemId(item.avID, blockId);
            if (!itemID) {
                notify(t("common.missingRowId"), 3000, "error");
                return;
            }
            // originalInput 记录的是用户的文本输入，地图选点后已失效，显式置空
            await this.repository.setValue(item.avID, item.keyID, itemID, {
                location: { name: value.name, latitude: value.latitude, longitude: value.longitude, originalInput: null }
            });
            this.scheduleRefresh(true, new Set([blockId]));
        } catch (error) {
            notify(t("common.saveFailed", { message: toErrorMessage(error) }), 5000, "error");
        }
    }

    private editAsset(item: DisplayItem, element: HTMLElement): void {
        if (!this.options.isFeatureEnabled("inline-edit")) return;
        const blockId = this.blockIdFor(element);
        if (!blockId) {
            notify(t("common.missingBlockId"), 3000, "error");
            return;
        }
        void this.openEditor(blockId, item, element, true);
    }

    private async openEditor(blockId: string, item: DisplayItem, element: HTMLElement, allowReadOnlyField = false): Promise<void> {
        if (!this.canEditItem(item, allowReadOnlyField)) return;
        // 保存后仅定向强制刷新被编辑的块；同列其他块的更新由 websocket 广播
        // （transactions / refreshAttributeView）触发，避免每次编辑保存都使
        // 全部可见块的缓存失效（N+1 请求放大）。
        const onEdited = () => this.scheduleRefresh(true, new Set([blockId]));
        try {
            if (item.type === "template") {
                enableInlineEdit({
                    element,
                    avID: item.avID,
                    blockID: blockId,
                    itemID: "",
                    keyID: item.keyID,
                    keyName: item.keyName,
                    keyType: item.keyType,
                    currentValue: item.rawValue,
                    template: item.template,
                    selectOptions: item.selectOptions,
                    relation: item.relation,
                    app: this.options.app,
                    onSave: onEdited
                });
                return;
            }
            const itemID = await this.repository.getItemId(item.avID, blockId);
            if (!itemID) {
                notify(t("common.missingRowId"), 3000, "error");
                return;
            }
            if (!element.isConnected || !this.canEditItem(item, allowReadOnlyField)) return;
            enableInlineEdit({
                element,
                avID: item.avID,
                blockID: blockId,
                itemID,
                keyID: item.keyID,
                keyName: item.keyName,
                keyType: item.keyType,
                currentValue: item.rawValue,
                selectOptions: item.selectOptions,
                relation: item.relation,
                app: this.options.app,
                onSave: onEdited
            });
        } catch (error) {
            const message = toErrorMessage(error);
            notify(t("common.fetchRowIdFailed", { message }), 5000, "error");
        }
    }

    private canEditItem(item: DisplayItem, allowReadOnlyField = false): boolean {
        return (allowReadOnlyField || isInlineEditableField(item.type)) &&
            this.options.isFeatureEnabled("inline-edit") &&
            requiredFeaturesForField(item.type).every(feature => this.options.isFeatureEnabled(feature));
    }

    private navigate(target: DisplayNavigationTarget, openInSplit: boolean): void {
        if (target.kind === "block") {
            this.options.openBlock(target.blockId, openInSplit);
            return;
        }
        if (target.kind === "map") {
            // 地图外链在新窗口打开，openInSplit（Ctrl/Cmd 点击）不适用；
            // 没有坐标的位置字段无从生成外链，直接忽略
            const { latitude, longitude } = target;
            if (typeof latitude !== "number" || typeof longitude !== "number") return;
            openAmapLink({ latitude, longitude, name: target.name });
            return;
        }
        this.options.openAsset(target.path, openInSplit);
    }

    private async runWithConcurrency(tasks: Array<() => Promise<void>>, limit: number): Promise<void> {
        let cursor = 0;
        const worker = async () => {
            while (cursor < tasks.length) {
                const task = tasks[cursor++];
                await task();
            }
        };
        await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
    }

    /** 取走累计的受信块 ID（观察到的绑定变化、插件自身的添加动作）。 */
    private takeTrustedBlockIds(): Set<string> {
        if (this.pendingTrustedBlockIds.size === 0) return new Set();
        const trusted = new Set(this.pendingTrustedBlockIds);
        this.pendingTrustedBlockIds.clear();
        return trusted;
    }
}

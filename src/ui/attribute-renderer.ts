import { CARD_PADDINGS, CARD_RADII, DisplayConfig, isSafeColor, LIST_ITEM_RADII, LIST_LINE_HEIGHTS, LIST_ROW_GAPS, LIST_VALUE_LINES } from "@/config/display-config";
import { AssetReference, DisplayItem, DisplayNavigationTarget, DisplaySegment, isInlineEditableField } from "@/core/types";
import { getAVColorStyle, mountAVColorVars } from "@/domain/option-color";
import { AV_RICH_TEXT_CLASS, getAVRichTextPreviewHTML, renderAVRichTextElements } from "@/domain/rich-text";
import { t } from "@/i18n";
import { assetLabel, assetThumbnailUrl } from "@/ui/asset-utils";
import { createIconButton, iconElement } from "@/libs/dom";

// URL 字段值来自数据库内容（用户可控），仅允许已知协议，防止 javascript: 等注入
const NAVIGATION_URL_PROTOCOLS = new Set(["http:", "https:", "siyuan:", "mailto:"]);

function isSafeNavigationUrl(value: string): boolean {
    try {
        return NAVIGATION_URL_PROTOCOLS.has(new URL(value).protocol);
    } catch {
        return false;
    }
}

export interface RenderContext {
    blockId: string;
    config: DisplayConfig;
    canInlineEdit: boolean;
    onEdit: (item: DisplayItem, element: HTMLElement) => void;
    onInlineEditLocked: () => void;
    onNavigate: (target: DisplayNavigationTarget, event: MouseEvent) => void;
    /** 位置字段 chip 点击：打开应用内地图（预览 + 可选编辑） */
    onOpenLocation: (item: DisplayItem, element: HTMLElement) => void;
    onShowRollupSources: (item: DisplayItem, element: HTMLElement) => void;
    onPreviewAsset: (item: DisplayItem, element: HTMLElement, event: MouseEvent) => void;
    onContextMenu: (item: DisplayItem, element: HTMLElement, event: MouseEvent) => void;
}

export class AttributeRenderer {
    private readonly signatures = new WeakMap<HTMLElement, string>();
    private readonly protectedContainers = new WeakSet<HTMLElement>();
    private readonly itemSignatures = new WeakMap<DisplayItem[], string>();
    private readonly configSignatures = new WeakMap<DisplayConfig, string>();
    private readonly listMetrics = new WeakMap<HTMLElement, { height: number; fieldNameWidth: number }>();
    /** 列表容器 → 是否把字段名统一为最长字段名宽度（关闭对齐时跳过列宽测量） */
    private readonly listAlignFieldNames = new WeakMap<HTMLElement, boolean>();
    // 列表模式：列表高度决定块边缘预留空间，尺寸变化（字段增删、换行重排）需同步。
    // 列表位置由 CSS 锚定在块边缘，不依赖块高度，无须观察宿主块。
    private readonly listSpaceObserver = new ResizeObserver(entries => {
        for (const entry of entries) {
            const list = entry.target as HTMLElement;
            // 容器随思源事务被替换后即失去引用，及时解除观察避免累积
            if (!list.isConnected) {
                this.listSpaceObserver.unobserve(list);
                continue;
            }
            if (!list.classList.contains("my-protyle-attr--av--list")) continue;
            const metrics = this.listMetrics.get(list);
            if (metrics) metrics.height = entry.contentRect.height;
            this.applyListSpace(list, entry.contentRect.height);
        }
    });

    render(parent: HTMLElement, items: DisplayItem[], context: RenderContext): void {
        // 容器挂在 .protyle-attr 内（思源识别的属性容器，编辑/合并/序列化时被安全忽略）
        const attributeContainer = [...parent.children].find(child => child.classList.contains("protyle-attr")) as HTMLElement | undefined;
        if (!attributeContainer) return;
        parent.classList.toggle("db-display--card", context.config.cardEnabled);
        const cardStyleClasses = ["db-display--card-border", "db-display--card-shadow", "db-display--card-flat", "db-display--card-left-bar", "db-display--card-glass"];
        parent.classList.remove(...cardStyleClasses);
        if (context.config.cardEnabled) {
            parent.classList.add(`db-display--card-${context.config.cardStyle}`);
        }
        this.applyCardStyleVars(parent, context.config);
        // 清理旧版本留下的宿主状态；之后仅操作 .protyle-attr 内的展示节点。
        parent.classList.remove("db-display--rendered", "db-display--list-above", "db-display--list-below");
        attributeContainer.classList.remove("db-display--has-list");
        // 容器块同样遵循用户选择的上方/下方布局；列表项的点号由位置类单独避让。
        const effectiveLayout = context.config.layout;
        const useList = effectiveLayout !== "inline"
            && items.length > 0
            && !parent.classList.contains("protyle-title");
        // A block can have multiple visible parents. Share the expensive item
        // serialization between those parents.
        let itemSignature = this.itemSignatures.get(items);
        if (!itemSignature) {
            itemSignature = JSON.stringify(items);
            this.itemSignatures.set(items, itemSignature);
        }
        let configSignature = this.configSignatures.get(context.config);
        if (!configSignature) {
            configSignature = JSON.stringify(this.visualConfig(context.config));
            this.configSignatures.set(context.config, configSignature);
        }
        const signature = `${itemSignature}|${context.canInlineEdit ? 1 : 0}|${effectiveLayout}|${configSignature}`;
        // 容器必须仍然存在且签名一致才跳过渲染：思源会在 updateAttrs 等事务中
        // 用 innerHTML 重建 .protyle-attr 内部（容器元素对象不变），清掉我们注入的
        // 节点，此时 WeakMap 中的旧签名已失效，必须重新注入。
        const existing = attributeContainer.querySelector<HTMLElement>(":scope > .my-protyle-attr--av");
        // 无内容且尚无容器时不创建（避免残留空白）
        if (items.length === 0 && !existing) return;
        const container = existing || document.createElement("div");
        this.protectTransientContainer(container);
        if (existing && this.signatures.get(container) === signature &&
            (items.length === 0 || container.childElementCount > 0)) {
            // The block can be rebuilt while the injected container survives.
            // Restore cached CSS values without forcing another layout read.
            this.syncListSpace(container, false);
            return;
        }
        // 列表模式追加位置修饰类：配合 CSS 显示在块上方或下方并纵向排列；
        // 文档块（标题）不参与列表模式；无内容的容器也不参与（避免预留空白条）
        const listPositionClass = effectiveLayout === "above"
            ? "my-protyle-attr--av--list-above"
            : "my-protyle-attr--av--list-below";
        const listColumnsClass = context.config.listMultiColumn
            ? "my-protyle-attr--av--list-multi"
            : "my-protyle-attr--av--list-single";
        const listStyleClass = context.config.listLayoutStyle === "waterfall"
            ? " my-protyle-attr--av--waterfall"
            : "";
        // 列表项样式变体类
        const itemStyleMap: Record<string, string> = {
            capsule: " my-protyle-attr--av--capsule",
            badge: " my-protyle-attr--av--badge",
            bordered: " my-protyle-attr--av--bordered",
            dot: " my-protyle-attr--av--dot",
            underline: " my-protyle-attr--av--underline",
            accent: " my-protyle-attr--av--accent"
        };
        const itemStyleClass = itemStyleMap[context.config.listItemStyle] || "";
        // 值行数上限：仅在限制生效时追加类，由 CSS 用 line-clamp 截断
        const clampClass = useList && context.config.listValueLines !== "unlimited"
            ? " my-protyle-attr--av--clamp"
            : "";
        const containerClass = this.getContainerClass(parent);
        container.className = useList
            ? `my-protyle-attr--av my-protyle-attr--av--list ${listPositionClass} ${listColumnsClass}${listStyleClass}${itemStyleClass}${clampClass}${containerClass}`
            : `my-protyle-attr--av${itemStyleClass}${containerClass}`;
        if (useList) {
            container.style.setProperty("--db-attr-list-font-size", `${context.config.listFontSize}px`);
            this.applyListStyleVars(container, context.config);
            this.listAlignFieldNames.set(container, context.config.alignFieldNames);
        } else {
            container.style.removeProperty("--db-attr-list-font-size");
            this.clearListStyleVars(container);
            this.setStyleVar(container, "--db-attr-list-radius", LIST_ITEM_RADII[context.config.listItemRadius]);
            this.listAlignFieldNames.delete(container);
        }
        // 容器随旧块被思源替换/重建时，据此定位所属块以支持一帧内快速恢复
        container.dataset.blockId = context.blockId;
        container.replaceChildren(...this.createItems(items, context));
        this.signatures.set(container, signature);
        // 容器始终位于 .protyle-attr 首位（原生徽标之前）；位置不对时归位
        if (container.parentElement !== attributeContainer || container.previousElementSibling !== null) {
            attributeContainer.insertBefore(container, attributeContainer.firstChild);
        }
        this.syncListSpace(container, true);
    }

    clear(parent: HTMLElement): void {
        const container = parent.querySelector<HTMLElement>(":scope > .protyle-attr > .my-protyle-attr--av");
        if (container) {
            this.listSpaceObserver.unobserve(container);
            this.signatures.delete(container);
            container.remove();
        }
        parent.style.removeProperty("--db-attr-list-space");
        // 旧版本曾写入块高度变量与状态 class，一并清理
        parent.style.removeProperty("--db-attr-block-height");
        parent.style.removeProperty("--db-card-radius");
        parent.style.removeProperty("--db-card-gap");
        parent.classList.remove(
            "db-display--rendered", "db-display--list-above", "db-display--list-below",
            "db-display--card", "db-display--card-border", "db-display--card-shadow",
            "db-display--card-flat", "db-display--card-left-bar", "db-display--card-glass"
        );
    }

    dispose(): void {
        this.listSpaceObserver.disconnect();
    }

    /**
     * 列表模式：把列表当前高度写入所在块的 --db-attr-list-space，供 CSS 预留
     * 顶部/底部空间。列表定位由 CSS 锚定在块边缘，与块内容高度无关；
     * 行内模式需要解除观察并清除变量。
     */
    private syncListSpace(container: HTMLElement, measure = true): void {
        const block = container.closest<HTMLElement>("[data-node-id]");
        if (!container.classList.contains("my-protyle-attr--av--list")) {
            this.listSpaceObserver.unobserve(container);
            block?.style.removeProperty("--db-attr-list-space");
            // 旧版本曾写入块高度变量，顺手清理
            block?.style.removeProperty("--db-attr-block-height");
            return;
        }
        this.listSpaceObserver.observe(container);
        const metrics = this.listMetrics.get(container);
        if (measure || !metrics) {
            const fieldNameWidth = this.syncListFieldNameWidth(container);
            const height = container.offsetHeight;
            this.listMetrics.set(container, { height, fieldNameWidth });
            this.applyListSpace(container, height);
        } else {
            if (metrics.fieldNameWidth > 0 && this.listAlignFieldNames.get(container) !== false) {
                container.style.setProperty("--db-attr-field-name-width", `${Math.ceil(metrics.fieldNameWidth)}px`);
            } else {
                container.style.removeProperty("--db-attr-field-name-width");
            }
            this.applyListSpace(container, metrics.height);
        }
    }

    /**
     * 卡片效果的可选样式：圆角与内边距。写入宿主块，供 styles/cards 的规则消费；
     * 未开启卡片时清除，避免残留影响后续重新开启。
     */
    private applyCardStyleVars(block: HTMLElement, config: DisplayConfig): void {
        if (!config.cardEnabled) {
            this.setStyleVar(block, "--db-card-radius", null);
            this.setStyleVar(block, "--db-card-gap", null);
            return;
        }
        this.setStyleVar(block, "--db-card-radius", CARD_RADII[config.cardRadius]);
        // 内边距同时决定属性列表与卡片边缘的间距（--db-card-gap），始终显式写入
        this.setStyleVar(block, "--db-card-gap", `${CARD_PADDINGS[config.cardPadding]}px`);
    }

    /**
     * 列表模式的可选样式：行高、行间距、值行数上限与胶囊圆角。
     * 全部写在容器上，随继承作用于列表内所有字段。
     */
    private applyListStyleVars(container: HTMLElement, config: DisplayConfig): void {
        this.setStyleVar(container, "--db-attr-list-line-height", String(LIST_LINE_HEIGHTS[config.listLineHeight]));
        this.setStyleVar(container, "--db-attr-list-row-gap", `${LIST_ROW_GAPS[config.listRowGap]}px`);
        const lines = LIST_VALUE_LINES[config.listValueLines];
        this.setStyleVar(container, "--db-attr-list-value-lines", lines > 0 ? String(lines) : null);
        this.setStyleVar(container, "--db-attr-list-radius", LIST_ITEM_RADII[config.listItemRadius]);
    }

    private clearListStyleVars(container: HTMLElement): void {
        this.setStyleVar(container, "--db-attr-list-line-height", null);
        this.setStyleVar(container, "--db-attr-list-row-gap", null);
        this.setStyleVar(container, "--db-attr-list-value-lines", null);
        this.setStyleVar(container, "--db-attr-list-radius", null);
    }

    /**
     * 写入自定义属性。渲染会在每次思源事务中对每个块调用，值未变化时跳过写入，
     * 避免长文档里产生上万次无意义的内联样式变更与样式重算。
     * value 为 null/undefined/空串时移除该属性（回落样式表内置值）。
     */
    private setStyleVar(element: HTMLElement, name: string, value: string | null | undefined): void {
        const current = element.style.getPropertyValue(name);
        if (!value) {
            if (current) element.style.removeProperty(name);
            return;
        }
        if (current !== value) element.style.setProperty(name, value);
    }

    /**
     * 展示属性不是块正文。显式隔离它，避免思源在字段附近接收到 Enter、
     * Backspace 等编辑事件后把注入 DOM 作为正文块的一部分进行转换。
     */
    private protectTransientContainer(container: HTMLElement): void {
        container.contentEditable = "false";
        container.spellcheck = false;
        container.dataset.dbDisplayTransient = "true";
        if (this.protectedContainers.has(container)) return;
        this.protectedContainers.add(container);
        container.addEventListener("mousedown", event => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.stopPropagation();
        }, true);
        // 字段自身的 click 处理器会先执行；这里只阻止事件继续进入编辑器。
        container.addEventListener("click", event => event.stopPropagation());
        container.addEventListener("beforeinput", event => {
            event.preventDefault();
            event.stopPropagation();
        });
        // 保留字段自己的键盘处理（模板编辑等），阻止其冒泡到思源正文。
        container.addEventListener("keydown", event => event.stopPropagation());
        container.addEventListener("dragstart", event => {
            event.preventDefault();
            event.stopPropagation();
        });
    }

    /** 与思源 isContainerBlock 一致，避免下方列表覆盖容器块的子编辑区域。 */
    private isContainerBlock(element: HTMLElement): boolean {
        return element.classList.contains("list") || element.classList.contains("li") ||
            element.classList.contains("sb") || element.classList.contains("bq") ||
            element.classList.contains("callout");
    }

    private getContainerClass(element: HTMLElement): string {
        if (element.classList.contains("li") || element.classList.contains("list")) {
            return " my-protyle-attr--container-list";
        }
        if (this.isContainerBlock(element)) return " my-protyle-attr--container";
        return "";
    }

    /** 将同一列表中的字段名统一为最长标签宽度，使所有字段值从同一列开始显示。 */
    private syncListFieldNameWidth(container: HTMLElement): number {
        // 关闭对齐时不写列宽变量：字段名回落为自身宽度，紧跟其后显示值
        if (this.listAlignFieldNames.get(container) === false) {
            container.style.removeProperty("--db-attr-field-name-width");
            return 0;
        }
        const widths = [...container.querySelectorAll<HTMLElement>(".db-display__field-name-label")]
            .map(name => Math.max(name.offsetWidth, name.scrollWidth));
        const width = Math.max(0, ...widths);
        if (width > 0) {
            container.style.setProperty("--db-attr-field-name-width", `${Math.ceil(width)}px`);
        } else {
            container.style.removeProperty("--db-attr-field-name-width");
        }
        return width;
    }

    private applyListSpace(container: HTMLElement, height: number): void {
        container.closest<HTMLElement>("[data-node-id]")
            ?.style.setProperty("--db-attr-list-space", `${Math.ceil(height)}px`);
    }

    private createItems(items: DisplayItem[], context: RenderContext): HTMLElement[] {
        const elements: HTMLElement[] = [];
        const avIds = new Set(items.map(it => it.avID).filter(Boolean));
        const shouldGroup = context.config.showDatabaseGroups && avIds.size > 1;
        let lastAvID: string | undefined;

        for (let index = 0; index < items.length;) {
            const item = items[index];
            if (shouldGroup && item.avID !== lastAvID) {
                lastAvID = item.avID;
                const dbName = item.avName || t("common.database", undefined, "Database");
                elements.push(this.createDatabaseGroupHeader(dbName));
            }
            if (item.type === "relation") {
                const group = [item];
                index++;
                while (index < items.length && this.belongsToRelationGroup(items[index], item)) {
                    group.push(items[index]);
                    index++;
                }
                elements.push(this.createRelationGroup(group, context));
                continue;
            }
            if (item.type === "mAsset" && item.asset) {
                const group = [item];
                index++;
                while (index < items.length && this.belongsToAssetGroup(items[index], item)) {
                    group.push(items[index]);
                    index++;
                }
                elements.push(this.createAssetGroup(group, context));
                continue;
            }
            elements.push(this.createItem(item, context));
            index++;
        }
        return elements;
    }

    private createDatabaseGroupHeader(name: string): HTMLElement {
        const header = document.createElement("div");
        header.className = "db-display__db-group-header";
        const icon = iconElement("iconDatabase");
        icon.classList.add("db-display__db-group-icon");
        const title = document.createElement("span");
        title.className = "db-display__db-group-title";
        title.textContent = name;
        header.append(icon, title);
        return header;
    }

    private belongsToRelationGroup(candidate: DisplayItem, item: DisplayItem): boolean {
        return candidate.type === "relation" && candidate.avID === item.avID && candidate.keyID === item.keyID;
    }

    private belongsToAssetGroup(candidate: DisplayItem, item: DisplayItem): boolean {
        return candidate.type === "mAsset" && Boolean(candidate.asset) && candidate.avID === item.avID && candidate.keyID === item.keyID;
    }

    private createAssetGroup(items: DisplayItem[], context: RenderContext): HTMLElement {
        const group = document.createElement("span");
        group.className = `db-display__asset-group${context.config.showFieldNames ? " db-display__asset-group--has-field-name" : ""}`;
        // 胶囊/强调条/圆点/线框等样式需要分组自带字段色
        if (context.config.listItemStyle !== "plain") this.applyColors(group, items[0], context.config);
        if (context.config.showFieldNames) group.appendChild(this.createFieldName(items[0].keyName, items[0], context.config));
        const values = document.createElement("span");
        values.className = "db-display__group-values";
        items.forEach(item => values.appendChild(this.createAssetItem(item, context, false)));
        group.appendChild(values);
        return group;
    }

    private createRelationGroup(items: DisplayItem[], context: RenderContext): HTMLElement {
        const group = document.createElement("span");
        group.className = `db-display__relation-group${context.config.showFieldNames ? " db-display__relation-group--has-field-name" : ""}`;
        // 胶囊/强调条/圆点/线框等样式需要分组自带字段色
        if (context.config.listItemStyle !== "plain") this.applyColors(group, items[0], context.config);
        if (context.config.showFieldNames) group.appendChild(this.createFieldName(items[0].keyName, items[0], context.config));
        const values = document.createElement("span");
        values.className = "db-display__group-values";
        items.forEach(item => values.appendChild(this.createRelationChip(item, context)));

        if (context.canInlineEdit && isInlineEditableField("relation")) {
            const edit = createIconButton("iconEdit", t("common.edit"), "db-display__relation-edit");
            edit.addEventListener("click", event => {
                event.stopPropagation();
                context.onEdit(items[0], edit);
            });
            values.appendChild(edit);
        }
        group.appendChild(values);
        return group;
    }

    private createRelationChip(item: DisplayItem, context: RenderContext): HTMLElement {
        if (item.navigation?.kind === "block") return this.createNavigationChip(item, context, false);
        return this.createReadonlyChip(item, context, false);
    }

    private createItem(item: DisplayItem, context: RenderContext): HTMLElement {
        if (item.type === "mAsset" && item.asset) return this.createAssetItem(item, context);
        if (item.type === "rollup") return this.createRollupChip(item, context);
        if (item.navigation?.kind === "block") return this.createNavigationChip(item, context, true);
        if (item.navigation?.kind === "map") return this.createNavigationChip(item, context, true);
        if (item.keyType === "url" && Boolean(item.rawValue)) return this.createUrlChip(item, context);
        return this.createEditableOrReadonlyChip(item, context);
    }

    private createNavigationChip(item: DisplayItem, context: RenderContext, includeFieldName: boolean): HTMLButtonElement {
        const element = document.createElement("button");
        element.type = "button";
        element.className = "db-display__chip db-display__chip--navigation";
        const target = item.navigation!;
        const plainText = this.populateChip(element, item, context, includeFieldName);
        // 块/关联字段显示目标块图标；未设置时回退为默认文档图标，保证各行起始一致。
        // 地图 chip 不加图标，保持与普通文本 chip 相同的形态
        if (target.kind === "block") {
            const icon = item.icon ? this.createBlockIcon(item.icon) : this.createDefaultBlockIcon();
            element.querySelector<HTMLElement>(".db-display__value")?.insertAdjacentElement("beforebegin", icon);
        }
        const label = target.kind === "block" ? t("common.openBlock") : target.kind === "map" ? t("common.openMap") : t("common.openFile");
        element.title = label;
        element.setAttribute("aria-label", this.chipLabel(item, plainText, includeFieldName));
        // 关联字段绑定块时标记为块引用，暴露其目标块 ID 供外部定位/跳转
        if (item.type === "relation" && target.kind === "block") {
            element.dataset.type = "block-ref";
            element.dataset.id = target.blockId;
        }
        this.applyColors(element, item, context.config);
        element.addEventListener("click", event => {
            event.stopPropagation();
            // 位置字段打开应用内地图（预览/编辑一体），其余按导航目标处理
            if (target.kind === "map") {
                context.onOpenLocation(item, element);
                return;
            }
            context.onNavigate(target, event);
        });
        return element;
    }

    private createRollupChip(item: DisplayItem, context: RenderContext): HTMLElement {
        const canShowSources = Boolean(item.sources?.length);
        const element = document.createElement(canShowSources ? "button" : "span");
        element.className = "db-display__chip db-display__chip--rollup";
        if (element instanceof HTMLButtonElement) element.type = "button";
        const plainText = this.populateChip(element, item, context, true);
        element.setAttribute("aria-label", this.chipLabel(item, plainText, true));
        this.applyColors(element, item, context.config);
        if (element instanceof HTMLButtonElement) {
            // 不设 title：截断时元素会带 ariaLabel 类渲染完整值提示，再设 title 会重复
            element.addEventListener("click", event => {
                event.stopPropagation();
                context.onShowRollupSources(item, element);
            });
        } else {
            element.classList.add("db-display__chip--readonly");
        }
        return element;
    }

    private createAssetItem(item: DisplayItem, context: RenderContext, includeFieldName = true): HTMLElement {
        const asset = item.asset!;
        if (asset.type === "image" && asset.content) return this.createImageAsset(item, asset, context, includeFieldName);

        const element = document.createElement(item.navigation ? "button" : "span");
        element.className = "db-display__chip db-display__asset db-display__asset--file";
        if (element instanceof HTMLButtonElement) element.type = "button";
        const icon = iconElement("iconFile");
        icon.classList.add("db-display__asset-icon");
        element.appendChild(icon);
        const plainText = this.populateChip(element, item, context, includeFieldName);
        element.setAttribute("aria-label", this.chipLabel(item, plainText, includeFieldName));
        this.applyColors(element, item, context.config);
        if (element instanceof HTMLButtonElement && item.navigation) {
            // 不设 title：截断时元素会带 ariaLabel 类渲染完整值提示，再设 title 会重复
            element.addEventListener("click", event => {
                event.stopPropagation();
                context.onNavigate(item.navigation!, event);
            });
        } else {
            element.classList.add("db-display__chip--readonly");
        }
        return element;
    }

    private createImageAsset(item: DisplayItem, asset: AssetReference, context: RenderContext, includeFieldName = true): HTMLElement {
        const wrapper = document.createElement("span");
        wrapper.className = "db-display__asset db-display__asset--image";
        if (includeFieldName && context.config.showFieldNames) wrapper.appendChild(this.createFieldName(item.keyName, item, context.config));

        const preview = document.createElement("button");
        preview.type = "button";
        preview.className = "db-display__asset-thumbnail ariaLabel";
        const label = assetLabel(asset);
        // 只保留 aria-label：元素带 ariaLabel 类，再设 title 会多出一条浏览器原生提示
        preview.setAttribute("aria-label", label || t("common.previewImage"));
        const name = label ? document.createElement("span") : undefined;
        if (name) {
            name.className = "db-display__asset-name db-display__asset-name--hidden";
            name.textContent = truncateDisplayText(normalizeDisplayText(label), context.config.maxDisplayLength);
            wrapper.appendChild(name);
        }

        const image = document.createElement("img");
        image.loading = "lazy";
        image.src = assetThumbnailUrl(asset.content || "");
        image.alt = label;
        image.addEventListener("error", () => {
            preview.classList.add("db-display__asset-thumbnail--failed");
            preview.replaceChildren(iconElement("iconFile"));
            name?.classList.remove("db-display__asset-name--hidden");
        }, { once: true });
        image.addEventListener("load", () => name?.classList.add("db-display__asset-name--hidden"), { once: true });
        preview.appendChild(image);
        this.applyColors(preview, item, context.config);
        preview.addEventListener("click", event => {
            event.stopPropagation();
            if ((event.ctrlKey || event.metaKey) && item.navigation) {
                context.onNavigate(item.navigation, event);
                return;
            }
            context.onPreviewAsset(item, preview, event);
        });
        this.enableContextMenu(preview, item, context);
        wrapper.appendChild(preview);
        return wrapper;
    }

    private createUrlChip(item: DisplayItem, context: RenderContext): HTMLElement {
        const href = String(item.rawValue || "");
        if (!isSafeNavigationUrl(href)) return this.createEditableOrReadonlyChip(item, context);
        const element = document.createElement("a");
        element.className = "db-display__chip";
        const plainText = this.populateChip(element, item, context, true);
        element.href = href;
        element.target = "_blank";
        element.rel = "noopener noreferrer";
        element.setAttribute("aria-label", this.chipLabel(item, plainText, true));
        this.applyColors(element, item, context.config);
        return element;
    }

    private createEditableOrReadonlyChip(item: DisplayItem, context: RenderContext): HTMLElement {
        const isTemplate = item.type === "template";
        const editable = this.isEditable(item, context);
        const element = document.createElement(isTemplate || !editable ? "span" : "button");
        element.className = "db-display__chip";
        if (element instanceof HTMLButtonElement) element.type = "button";
        const plainText = this.populateChip(element, item, context, true);
        element.setAttribute("aria-label", this.chipLabel(item, plainText, true));
        this.applyColors(element, item, context.config);

        if (isTemplate && editable) {
            element.setAttribute("role", "button");
            element.tabIndex = 0;
            const value = element.querySelector<HTMLElement>(".db-display__value");
            if (value) this.stopTemplateInteraction(value);
        }
        if (!editable) {
            element.classList.add("db-display__chip--readonly");
            if (!context.canInlineEdit && isInlineEditableField(item.type) && item.type !== "relation") {
                element.addEventListener(context.config.editTrigger, event => {
                    event.preventDefault();
                    event.stopPropagation();
                    context.onInlineEditLocked();
                });
            }
            return element;
        }
        element.addEventListener(context.config.editTrigger, event => {
            event.stopPropagation();
            context.onEdit(item, element);
        });
        if (isTemplate) {
            element.addEventListener("keydown", event => {
                const keyboardEvent = event as KeyboardEvent;
                if (keyboardEvent.key !== "Enter" && keyboardEvent.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                context.onEdit(item, element);
            });
        }
        return element;
    }

    private createReadonlyChip(item: DisplayItem, context: RenderContext, includeFieldName: boolean): HTMLSpanElement {
        const element = document.createElement("span");
        element.className = "db-display__chip db-display__chip--readonly";
        const plainText = this.populateChip(element, item, context, includeFieldName);
        element.setAttribute("aria-label", this.chipLabel(item, plainText, includeFieldName));
        this.applyColors(element, item, context.config);
        return element;
    }

    private populateChip(element: HTMLElement, item: DisplayItem, context: RenderContext, includeFieldName: boolean): string {
        const value = document.createElement("span");
        value.className = "db-display__value";
        const isTemplate = item.type === "template";
        const plainText = isTemplate
            ? this.renderTemplateValue(value, item.text, context.config.maxDisplayLength)
            : normalizeDisplayText(item.text);
        if (isTemplate) {
            // 模板值已由 renderTemplateValue 填充
        } else if (item.type === "checkbox" && context.config.checkboxStyle === "icon" && typeof item.rawValue === "boolean") {
            // 图标样式：用思源原生勾选图标替代文字，文字保留在 aria-label 中
            value.appendChild(this.createCheckboxIcon(item.rawValue));
        } else if (item.richText || item.richBlockDOM) {
            this.renderRichTextValue(value, item);
        } else if (item.segments?.length) {
            this.renderSegments(value, item.segments, context.config.maxDisplayLength);
        } else {
            value.textContent = truncateDisplayText(plainText, context.config.maxDisplayLength);
        }
        if (includeFieldName && context.config.showFieldNames) {
            element.append(this.createFieldName(item.keyName, item, context.config), value);
        } else {
            element.appendChild(value);
        }
        element.dataset.fieldType = item.type;
        if (item.type === "checkbox" && typeof item.rawValue === "boolean") {
            // 记录样式与勾选状态，供文字徽章/图标样式的 CSS 着色
            element.classList.add(`db-display__chip--checkbox-${context.config.checkboxStyle}`);
            element.dataset.checked = item.rawValue ? "1" : "0";
        }
        value.dataset.dbTruncated = plainText.length > context.config.maxDisplayLength ? "1" : "0";
        element.classList.toggle("ariaLabel", value.dataset.dbTruncated === "1");
        this.enableTruncatedTooltip(element, value);
        this.enableContextMenu(element, item, context);
        return plainText;
    }

    /**
     * 富文本字段预览：与思源数据库单元格（cell.ts:1214 的 .av__celltext--rich）同构，
     * 沿用同一个类名以便复用思源的排版样式，并由 renderAVRichTextElements 认得出节点。
     *
     * data-protyle-lite-render="safe" 不是装饰：mathRender 据此把 KaTeX 切到受限模式
     * （mathRender.ts:53 的 getMathRenderSecurity），chartRender/processRender 也据此
     * 跳过图表执行。少了它，字段内容里的公式会拿到可执行外部命令的权限。
     *
     * 预览内的链接与块引用不可点击：容器统一拦下了 mousedown/click 以隔离思源正文
     * 编辑器（见 protectTransientContainer），chip 的点击语义是「打开编辑面板」。
     */
    private renderRichTextValue(value: HTMLElement, item: DisplayItem): void {
        value.classList.add(AV_RICH_TEXT_CLASS, "b3-typography");
        value.dataset.protyleLiteRender = "safe";
        value.innerHTML = item.richText ? getAVRichTextPreviewHTML(item.richText)
            : getAVRichTextPreviewHTML(item.richBlockDOM || "", "blockDOM");
        if (!value.hasChildNodes()) value.textContent = item.text;
        renderAVRichTextElements(value);
    }

    /**
     * 多选字段分段渲染：每个选项一个色块（配色与数据库单元格内的原生选项一致，
     * 支持工作空间自定义色与明暗主题），总长超出上限时逐段截断。
     */
    private renderSegments(value: HTMLElement, segments: DisplaySegment[], maxLength: number): void {
        const totalLength = segments.reduce((sum, segment) => sum + segment.text.length, 0);
        const full = totalLength <= maxLength;
        let remaining = maxLength;
        // 自定义色以 CSS 变量挂在根节点上，供 var(--b3-font-background{N}) 解析
        mountAVColorVars();
        segments.forEach(segment => {
            if (!full && remaining <= 0) return;
            const chip = document.createElement("span");
            chip.className = "db-display__option-chip";
            chip.style.cssText = getAVColorStyle(segment.color, segment.resolvedColor);
            const text = document.createElement("span");
            if (full) {
                text.textContent = segment.text;
            } else {
                if (segment.text.length > remaining) {
                    text.textContent = `${segment.text.slice(0, Math.max(0, remaining - 1))}…`;
                    remaining = 0;
                } else {
                    text.textContent = segment.text;
                    remaining -= segment.text.length;
                }
            }
            chip.appendChild(text);
            value.appendChild(chip);
        });
    }

    /**
     * 目标块图标：unicode 码点串（如 "1f600"）或资源路径。
     */
    private createBlockIcon(icon: string): HTMLElement {
        if (icon.includes("/")) {
            const image = document.createElement("img");
            image.className = "db-display__block-icon";
            image.alt = "";
            image.src = encodeURI(icon);
            image.addEventListener("error", () => image.remove(), { once: true });
            return image;
        }
        const span = document.createElement("span");
        span.className = "db-display__block-icon db-display__block-icon--emoji";
        span.textContent = emojiFromUnicode(icon);
        return span;
    }

    /** 默认文档图标：目标块未设置图标时的占位，与思源搜索/文件树的 #iconFile 一致。 */
    private createDefaultBlockIcon(): HTMLElement {
        const span = document.createElement("span");
        span.className = "db-display__block-icon db-display__block-icon--default";
        span.appendChild(iconElement("iconFile"));
        return span;
    }

    /** 复选框图标：与思源数据库单元格相同的 iconCheck/iconUncheck。 */
    private createCheckboxIcon(checked: boolean): SVGSVGElement {
        const icon = iconElement(checked ? "iconCheck" : "iconUncheck");
        icon.classList.add("db-display__checkbox-icon", checked ? "db-display__checkbox-icon--checked" : "db-display__checkbox-icon--unchecked");
        return icon;
    }

    private createFieldName(keyName: string, item: DisplayItem, config: DisplayConfig): HTMLSpanElement {
        const cell = document.createElement("span");
        cell.className = "db-display__field-name";
        const label = document.createElement("span");
        label.className = "db-display__field-name-label";
        label.textContent = `${keyName}: `;
        // 背景色应用在文字内层：列表模式将外层扩展为统一列宽时，空白填充区不显示背景。
        this.applyFieldNameColors(label, item, config);
        cell.appendChild(label);
        return cell;
    }

    /**
     * 字段名样式：背景与所在 chip 一致（含按值覆盖的背景），颜色恒为字段色。
     */
    private applyFieldNameColors(element: HTMLElement, item: DisplayItem, config: DisplayConfig): void {
        const valueRule = config.valueColors[item.text];
        const rule = typeof valueRule === "string" ? { color: valueRule } : valueRule;
        const color = config.fieldColors[item.type];
        const background = rule?.bg || config.fieldBackgrounds[item.type];
        if (isSafeColor(color)) element.style.color = color;
        if (isSafeColor(background)) element.style.setProperty("--db-chip-background", background);
    }

    private chipLabel(item: DisplayItem, text: string, includeFieldName: boolean): string {
        return includeFieldName ? `${item.keyName}: ${text}` : text;
    }

    private isEditable(item: DisplayItem, context: RenderContext): boolean {
        return context.canInlineEdit && isInlineEditableField(item.type) && item.type !== "relation";
    }

    private enableContextMenu(element: HTMLElement, item: DisplayItem, context: RenderContext): void {
        element.addEventListener("contextmenu", event => {
            event.preventDefault();
            event.stopPropagation();
            context.onContextMenu(item, element, event);
        });
    }

    /** Checks CSS clipping only when a user actually hovers or focuses a chip. */
    private enableTruncatedTooltip(element: HTMLElement, value: HTMLElement): void {
        const update = (): void => {
            const truncated = value.dataset.dbTruncated === "1"
                || value.scrollWidth > value.clientWidth + 1
                || value.scrollHeight > value.clientHeight + 1;
            element.classList.toggle("ariaLabel", truncated);
        };
        element.addEventListener("pointerover", update);
        element.addEventListener("focusin", update);
    }

    private renderTemplateValue(value: HTMLElement, content: string, maxLength: number): string {
        const sanitizer = window.DOMPurify;
        if (!sanitizer) {
            const plainText = document.createElement("span");
            plainText.textContent = content;
            const text = normalizeDisplayText(plainText.textContent || "");
            value.textContent = truncateDisplayText(text, maxLength);
            return text;
        }

        const source = document.createElement("span");
        source.innerHTML = sanitizer.sanitize(content);
        const text = normalizeDisplayText(source.textContent || "");
        if (text.length > maxLength) {
            value.textContent = truncateDisplayText(text, maxLength);
        } else {
            value.append(...Array.from(source.childNodes));
        }
        return text;
    }

    private stopTemplateInteraction(value: HTMLElement): void {
        value.querySelectorAll<HTMLElement>("a, button, input, select, textarea, label, summary").forEach(interactive => {
            ["click", "mousedown", "pointerdown", "keydown"].forEach(eventName => {
                interactive.addEventListener(eventName, event => event.stopPropagation());
            });
        });
    }

    private applyColors(element: HTMLElement, item: DisplayItem, config: DisplayConfig): void {
        const valueRule = config.valueColors[item.text];
        const rule = typeof valueRule === "string" ? { color: valueRule } : valueRule;
        const color = rule?.color || config.fieldColors[item.type];
        const background = rule?.bg || config.fieldBackgrounds[item.type];
        if (isSafeColor(color)) {
            element.style.color = color;
            element.style.setProperty("--db-chip-color", color);
        }
        if (isSafeColor(background)) element.style.setProperty("--db-chip-background", background);
    }

    private visualConfig(config: DisplayConfig): unknown {
        return {
            max: config.maxDisplayLength,
            showFieldNames: config.showFieldNames,
            listFontSize: config.listFontSize,
            listMultiColumn: config.listMultiColumn,
            listLayoutStyle: config.listLayoutStyle,
            listItemStyle: config.listItemStyle,
            listLineHeight: config.listLineHeight,
            listRowGap: config.listRowGap,
            listValueLines: config.listValueLines,
            listItemRadius: config.listItemRadius,
            alignFieldNames: config.alignFieldNames,
            cardEnabled: config.cardEnabled,
            cardStyle: config.cardStyle,
            cardRadius: config.cardRadius,
            cardPadding: config.cardPadding,
            editTrigger: config.editTrigger,
            layout: config.layout,
            colors: config.fieldColors,
            backgrounds: config.fieldBackgrounds,
            values: config.valueColors,
            showDatabaseGroups: config.showDatabaseGroups
        };
    }
}

function normalizeDisplayText(value: string): string {
    return value.replace(/\s+/g, " ").trim();
}

/**
 * 思源块图标的 unicode 码点串（如 "1f600" 或 "1f3c3-1f3fb"）转 emoji 文本；
 * 解析失败时原样返回。
 */
function emojiFromUnicode(unicode: string): string {
    try {
        const result = unicode.split("-").map(part => String.fromCodePoint(parseInt(part.length < 5 ? `0${part}` : part, 16))).join("");
        return result.includes("\uFFFD") ? unicode : result;
    } catch {
        return unicode;
    }
}

function truncateDisplayText(value: string, maxLength: number): string {
    return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
}

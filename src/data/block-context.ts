import { fetchSyncPost, IWebSocketData } from "siyuan";

/** WS 目标可能包含行或单元格 ID。只有已从块元素或添加操作确认的 ID 才允许缺少绑定标记。 */
export function getVisibleAttributeBlockParents(
    targetBlockIds?: ReadonlySet<string>,
    trustedBlockIds?: ReadonlySet<string>
): Map<string, HTMLElement[]> {
    const parentsByBlockId = new Map<string, HTMLElement[]>();
    const selector = trustedBlockIds?.size ? "[data-node-id]" : "[custom-avs][data-node-id]";
    document.querySelectorAll<HTMLElement>(selector).forEach(element => {
        const blockId = element.dataset.nodeId;
        if (!blockId || element.classList.contains("protyle-title")) return;
        if (!trustedBlockIds?.has(blockId)) {
            if (targetBlockIds && !targetBlockIds.has(blockId)) return;
            if (!element.hasAttribute("custom-avs")) return;
        }
        const parents = parentsByBlockId.get(blockId);
        if (parents) {
            parents.push(element);
        } else {
            parentsByBlockId.set(blockId, [element]);
        }
    });
    return parentsByBlockId;
}

export function getVisibleAttributeBlockIds(): string[] {
    return [...getVisibleAttributeBlockParents().keys()];
}

// 块 ID 白名单：思源默认 ID 为时间戳-字母数字，用户也可自定义含 CJK 的 ID，
// 因此允许任意文字/数字；排除引号等字符后再拼接 SQL（与转义互为兜底）
const SAFE_BLOCK_ID = /^[\p{L}\p{N}_-]+$/u;

export async function resolveDocumentId(blockId: string): Promise<string> {
    if (!blockId) return "";
    if (!SAFE_BLOCK_ID.test(blockId)) return blockId;
    const escapedId = blockId.replace(/'/g, "''");
    const response = await fetchSyncPost("/api/query/sql", { stmt: `SELECT root_id FROM blocks WHERE id = '${escapedId}'` }) as IWebSocketData;
    if (response.code !== 0 || !Array.isArray(response.data)) return blockId;
    return response.data[0]?.root_id || blockId;
}

export async function getCurrentDocumentId(detail: unknown): Promise<string> {
    const eventDetail = detail as { protyle?: { block?: { id?: string; rootID?: string } } };
    const block = eventDetail?.protyle?.block;
    // 聚焦子块时 id 可能是子块 ID。优先使用宿主给出的文档 ID，避免依赖 SQL 索引。
    return block?.rootID || resolveDocumentId(block?.id || "");
}

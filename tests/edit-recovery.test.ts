// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDisplayConfig } from "@/config/display-config";
import { DisplayController } from "@/services/display-controller";

const id = "20261020121212-abc1234";
const av = "20261020131313-abc1234";
const display = ".my-protyle-attr--av";
const attr = '<div class="protyle-attr" contenteditable="false"></div>';
const paragraph = (bound = true) => `<div data-node-id="${id}" data-type="NodeParagraph" class="p"
    ${bound ? `custom-avs="${av}"` : ""}><div contenteditable="true">正文</div>${attr}</div>`;
const table = {
    avID: av, avName: "任务",
    keyValues: [{ key: { id: "key", name: "状态", type: "text" }, values: [{ text: { content: "进行中" } }] }]
};

describe("编辑正文后的属性恢复", () => {
    let controller: DisplayController;
    let editor: HTMLElement;
    const request = vi.fn();
    const block = () => editor.firstElementChild as HTMLElement;
    const settle = () => vi.advanceTimersByTimeAsync(400);
    const deferNextResponse = () => {
        let finish!: (result: { code: number; data: typeof table[] }) => void;
        request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        return (data: typeof table[]) => finish({ code: 0, data });
    };
    const startSlowRefresh = async () => {
        const finish = deferNextResponse();
        controller.scheduleRefresh(true);
        await vi.advanceTimersByTimeAsync(25);
        return finish;
    };

    beforeEach(async () => {
        vi.useFakeTimers();
        vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
        vi.stubGlobal("CSS", { escape: (value: string) => value });
        vi.stubGlobal("__avStub", request.mockReset().mockResolvedValue({ code: 0, data: [table] }));
        document.body.innerHTML = `<div class="protyle"><div class="protyle-wysiwyg">${paragraph()}</div></div>`;
        editor = document.querySelector(".protyle-wysiwyg")!;
        controller = new DisplayController({
            app: {} as never, getConfig: () => readDisplayConfig(() => undefined),
            isFeatureEnabled: () => true, openBlock: vi.fn(), openAsset: vi.fn(), hideField: vi.fn()
        });
        await controller.switchDocument({ protyle: { block: { rootID: "doc" } } });
        await settle();
        expect(block().querySelector(display)?.textContent).toBe("进行中");
    });

    afterEach(() => {
        controller?.dispose();
        document.body.replaceChildren();
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("连续替换段落时当帧恢复，不逐字请求内核", async () => {
        for (let i = 0; i < 5; i++) {
            const old = block();
            old.insertAdjacentHTML("afterend", paragraph().replace("正文", "正文" + i));
            old.remove();
            await Promise.resolve();
            expect(block().querySelector(display)?.textContent).toBe("进行中");
        }
        await settle();
        expect(request).toHaveBeenCalledTimes(1);
        expect(block().firstElementChild?.textContent).toBe("正文4");
        expect(block().querySelectorAll(display)).toHaveLength(1);
    });

    it("新块缺少绑定标记时按原 ID 重新查库，同时保留分屏副本", async () => {
        const mirror = block().cloneNode(true) as HTMLElement;
        editor.appendChild(mirror);
        block().outerHTML = paragraph(false);
        await settle();
        expect(block().getAttribute("custom-avs")).toBe(av);
        expect(block().querySelector(display)?.textContent).toBe("进行中");
        expect(mirror.querySelectorAll(display)).toHaveLength(1);
        expect(request).toHaveBeenCalledWith("/api/av/getAttributeViewKeys", expect.objectContaining({ id }));
        expect(request).toHaveBeenCalledTimes(2);
    });

    it("旧块移除和新块插入分开到达时仍能恢复", async () => {
        block().remove();
        await vi.advanceTimersByTimeAsync(40);
        editor.innerHTML = paragraph(false);
        await settle();
        expect(block().querySelector(display)?.textContent).toBe("进行中");
    });

    it("属性栏稍后才创建，或只清空插件容器内部时也能恢复", async () => {
        block().lastElementChild!.remove();
        await settle();
        block().insertAdjacentHTML("beforeend", attr);
        await settle();
        expect(block().querySelector(display)?.textContent).toBe("进行中");
        block().querySelector(display)!.replaceChildren();
        await settle();
        expect(block().querySelector(display)?.textContent).toBe("进行中");
    });

    it("内核确认已解绑时不使用旧缓存，也不会循环刷新", async () => {
        request.mockResolvedValue({ code: 0, data: [] });
        block().outerHTML = paragraph(false);
        await settle();
        expect(request).toHaveBeenCalledTimes(2);
        await settle();
        expect(block().hasAttribute("custom-avs")).toBe(false);
        expect(block().querySelector(display)).toBeNull();
        expect(request).toHaveBeenCalledTimes(2);
    });

    it("全量刷新期间继续输入，先保留属性，再把新值渲染到替换后的块", async () => {
        const finish = await startSlowRefresh();
        block().outerHTML = paragraph();
        await Promise.resolve();
        expect(block().querySelector(display)?.textContent).toBe("进行中");
        const updated = structuredClone(table);
        updated.keyValues[0].values[0].text.content = "已完成";
        finish([updated]);
        await settle();
        expect(block().querySelector(display)?.textContent).toBe("已完成");
        expect(request).toHaveBeenCalledTimes(2);
    });

    it("请求未返回时原地解绑，旧响应不会补回绑定标记", async () => {
        const finish = await startSlowRefresh();
        request.mockResolvedValue({ code: 0, data: [] });
        block().removeAttribute("custom-avs");
        block().lastElementChild!.replaceChildren();
        await vi.advanceTimersByTimeAsync(30);
        finish([table]);
        await settle();
        expect(block().hasAttribute("custom-avs")).toBe(false);
        expect(block().querySelector(display)).toBeNull();
        expect(request).toHaveBeenCalledTimes(3);
    });

    it("核对绑定期间再次输入并换块，仍能找回最新的段落", async () => {
        const finish = deferNextResponse();
        block().outerHTML = paragraph(false);
        await settle();
        block().outerHTML = paragraph(false).replace("正文", "继续输入");
        finish([table]);
        await settle();
        expect(block().firstElementChild?.textContent).toBe("继续输入");
        expect(block().querySelector(display)?.textContent).toBe("进行中");
        expect(block().getAttribute("custom-avs")).toBe(av);
    });
});

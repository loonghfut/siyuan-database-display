import { describe, expect, it } from "vitest";
import { databaseSearchEntries } from "@/ui/database-picker";

const database = { avID: "db", avName: "任务", blockID: "root", hPath: "/工作" };
const results = [{
    ...database,
    children: [
        { ...database, viewID: "list", viewLayout: "list", viewName: "列表" },
        { ...database, viewID: "chart", viewLayout: "chart", viewName: "趋势", matched: true, blockID: "mirror" }
    ]
}];

describe("思源数据库搜索", () => {
    it("仅命中视图名时回车选择该视图并使用它的数据库块", () => {
        const { entries, focus } = databaseSearchEntries(results, "趋势", new Set(), true);
        expect(entries[focus]).toMatchObject({
            avID: "db", viewID: "chart", blockID: "mirror", viewLayout: "chart", name: "任务 (趋势)"
        });
    });

    it("父库命中或没有搜索词时优先选择父库", () => {
        expect(databaseSearchEntries([{ ...results[0], matched: true }], "任务", new Set(), true).focus).toBe(0);
        expect(databaseSearchEntries(results, " ", new Set(), true).focus).toBe(0);
    });

    it("字段设置只显示数据库，常用视图可单独排除", () => {
        expect(databaseSearchEntries(results, "", new Set()).entries).toHaveLength(1);
        const { entries, focus } = databaseSearchEntries(results, "趋势", new Set(["db:list"]), true);
        expect(entries).toHaveLength(2);
        expect(entries[focus].viewID).toBe("chart");
        expect(databaseSearchEntries(results, "", new Set(["db"]), true).entries).toEqual([]);
    });
});

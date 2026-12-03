import { describe, expect, it } from "vitest";
import { fillTemplate } from "./template";

describe("fillTemplate", () => {
  it("替换所有同名占位符，缺值的占位符原样保留", () => {
    expect(fillTemplate("{n} / {n} · {missing}", { n: 3 })).toBe("3 / 3 · {missing}");
  });

  it("值里的 $& / $' / $1 等替换模式原样输出", () => {
    expect(fillTemplate("打开「{name}」", { name: "a$&b$'c$1$$" })).toBe("打开「a$&b$'c$1$$」");
  });

  it("值里出现其他占位符时不会被二次替换", () => {
    expect(fillTemplate("{name}：{reason}", { name: "x{reason}", reason: "boom" })).toBe(
      "x{reason}：boom",
    );
  });

  it("不会读取原型链上的同名属性", () => {
    expect(fillTemplate("{toString}", {})).toBe("{toString}");
  });
});

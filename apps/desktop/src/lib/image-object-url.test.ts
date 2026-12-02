import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { base64ToBlob, useImageObjectUrl } from "./image-object-url";

const image = { type: "image" as const, data: "AAEC", mimeType: "image/png" };

describe("useImageObjectUrl", () => {
  const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  afterEach(() => {
    Object.assign(URL, { createObjectURL: original.create, revokeObjectURL: original.revoke });
  });

  it("挂载后解码成 Blob URL，卸载时释放", () => {
    const create = vi.fn(() => "blob:primus/1");
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const { result, unmount } = renderHook(() => useImageObjectUrl(image));
    expect(result.current).toBe("blob:primus/1");
    expect(create).toHaveBeenCalledTimes(1);
    unmount();
    expect(revoke).toHaveBeenCalledWith("blob:primus/1");
  });

  it("每次渲染传入内容相同的新对象：不重新解码、不换 URL", () => {
    const create = vi.fn(() => "blob:primus/1");
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const { result, rerender } = renderHook(() => useImageObjectUrl({ ...image }));
    rerender();
    rerender();
    expect(result.current).toBe("blob:primus/1");
    expect(create).toHaveBeenCalledTimes(1);
    expect(revoke).not.toHaveBeenCalled();
  });

  it("不支持 Blob URL 时退回 data URL", () => {
    Object.assign(URL, { createObjectURL: undefined });
    const { result } = renderHook(() => useImageObjectUrl(image));
    expect(result.current).toBe("data:image/png;base64,AAEC");
  });

  it("base64 解码为原始字节", async () => {
    const blob = base64ToBlob(image);
    expect(blob.type).toBe("image/png");
    expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([0, 1, 2]);
  });
});

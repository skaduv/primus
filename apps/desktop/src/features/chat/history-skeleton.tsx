import { strings } from "@/lib/strings";

/** 骨架里一轮对话的形状：用户气泡宽度与回复的几行宽度（百分比），模拟真实历史的节奏 */
const ROWS: { user: number; reply: number[] }[] = [
  { user: 46, reply: [92, 84, 58] },
  { user: 30, reply: [88, 70] },
  { user: 54, reply: [94, 90, 76, 40] },
];

/**
 * 打开历史会话、历史消息到达前的占位：与时间线同样的布局（右侧用户气泡、左侧回复正文），
 * 让窗口立即有内容而不是白屏。整块只做透明度呼吸（合成器处理，不重绘），系统“减少动态效果”时静止；
 * 历史一到就被真实消息替换。
 */
export function HistorySkeleton() {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={strings.chat.historyLoading}
      data-testid="history-skeleton"
      className="history-skeleton flex flex-col gap-6"
    >
      {ROWS.map((row, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 固定的装饰性占位，不会重排
        <div key={i} className="flex flex-col gap-3" aria-hidden="true">
          <div className="h-9 self-end rounded-2xl bg-hover" style={{ width: `${row.user}%` }} />
          <div className="flex flex-col gap-2">
            {row.reply.map((w, j) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: 同上
              <div key={j} className="h-3.5 rounded-full bg-hover" style={{ width: `${w}%` }} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

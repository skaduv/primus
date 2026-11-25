"use client";

// 麦克风按钮 ↔ 录音控制组：按下后平滑展开为脉动微点、计时器与圆形停止键，
// 声波可视化由输入框底部的 VoiceMurmurOverlay 点阵画布承担。动画在 globals.css 的 .voice-pill。
import { Icon } from "@/components/icons";
import { glassButtonClass, useGlassStyle } from "@/components/layout/glass-panel";
import { GlassButton } from "@/components/ui/glass-button";
import { Tooltip } from "@/components/ui/tooltip";
import { strings } from "@/lib/strings";

const t = strings.chat.voice;

function clock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function VoiceButton({
  recording,
  stopping,
  elapsed,
  disabled,
  onStart,
  onStop,
}: {
  recording: boolean;
  stopping?: boolean;
  elapsed: number;
  disabled?: boolean;
  onStart: () => void;
  onStop: () => void;
}) {
  const glass = useGlassStyle();
  return (
    <div className="voice-pill" data-recording={recording || undefined}>
      <span className="voice-idle absolute inset-y-0 right-0 flex items-center">
        <Tooltip content={t.start}>
          <GlassButton
            size={30}
            {...glass}
            aria-label={t.start}
            disabled={disabled || recording}
            tabIndex={recording ? -1 : undefined}
            aria-hidden={recording || undefined}
            onClick={onStart}
            className={glassButtonClass}
          >
            <Icon name="mic" size="sm" />
          </GlassButton>
        </Tooltip>
      </span>
      <span className="voice-live" aria-hidden={!recording || undefined}>
        <span className="voice-dot size-[6px] shrink-0 rounded-full bg-fg" />
        <span
          role="timer"
          aria-label={`${t.recording} ${clock(elapsed)}`}
          className="voice-time shrink-0 text-2xs text-muted tabular-nums"
        >
          {clock(elapsed)}
        </span>
        <Tooltip content={t.stop}>
          <button
            type="button"
            aria-label={t.stop}
            disabled={stopping}
            tabIndex={recording ? undefined : -1}
            onClick={onStop}
            className="ml-auto grid size-[30px] shrink-0 place-items-center rounded-full bg-bubble text-fg ring-1 ring-border outline-none transition-[transform,background-color,opacity] hover:bg-hover active:scale-90 focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50"
          >
            <Icon name="stop" size="2xs" />
          </button>
        </Tooltip>
      </span>
    </div>
  );
}

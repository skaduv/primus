"use client";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/glass-tabs";
import {
  type InspectorTab,
  setInspectorTab,
  useChangesStore,
} from "@/features/changes/changes-store";
import { ChangesView } from "@/features/changes/changes-view";
import { FilePreview } from "@/features/files/file-preview";
import { strings } from "@/lib/strings";
import { GlassPanel } from "./glass-panel";
import { seamBleedStyle, sidePanelSeamStyle, sideShellClass } from "./seam";

// 右栏（可拖动、可收起，第 16.2 节）：变更 · 预览。点击回复里的文件、或一轮结束时 Agent 写出的文件在“预览”打开；
// “变更”列出本会话 Agent 改过的文件（ADR 0026）。
export function InspectorPanel({ width }: { width: number }) {
  const tab = useChangesStore((s) => s.tab);
  const count = useChangesStore((s) => (s.data?.available ? s.data.files.length : 0));
  return (
    <div className={sideShellClass} style={{ width, ...sidePanelSeamStyle("right") }}>
      <GlassPanel className="shrink-0 shadow-none" style={seamBleedStyle("right", width)}>
        <aside aria-label={strings.layout.inspector} className="flex h-full flex-col p-3">
          <Tabs
            value={tab}
            onValueChange={(v) => setInspectorTab(v as InspectorTab)}
            className="flex h-full min-h-0 flex-col gap-2"
          >
            <TabsList className="self-start">
              <TabsTrigger value="changes">
                {strings.changes.tab}
                {count > 0 && <span className="ml-1 text-2xs text-muted">{count}</span>}
              </TabsTrigger>
              <TabsTrigger value="preview">{strings.changes.previewTab}</TabsTrigger>
            </TabsList>
            <TabsContent
              value="changes"
              className="flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
            >
              <ChangesView />
            </TabsContent>
            <TabsContent
              value="preview"
              forceMount
              className="flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
            >
              <FilePreview />
            </TabsContent>
          </Tabs>
        </aside>
      </GlassPanel>
    </div>
  );
}

"use client";

// 页头「新建知识库」弹窗：名称、描述，以及可选的向量 / 摘要模型（从 Primind 拉取可用模型）。
// 只在弹窗由关到开时重置表单并拉取模型，后台刷新不会清空用户输入；模型拉取失败时给出提示而不是静默隐藏。
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/ui/glass-dialog";
import {
  SettingsAlert,
  SettingsSelect,
  settingsButtonClass,
  settingsInputClass,
  settingsPrimaryButtonClass,
} from "@/features/settings/settings-section";
import { getPlatform } from "@/lib/platform";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";
import {
  DEFAULT_SEPARATORS,
  errorMessage,
  isEmbeddingModel,
  isSummaryModel,
  type KnowledgeBaseItem,
  mapModelItems,
  type RemoteModelItem,
} from "./knowledge-utils";

const t = strings.knowledge;
const tCreate = t.createDialog;

export interface CreateKbDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 未登录时只显示登录引导 */
  needsLogin: boolean;
  /** 当前知识库列表，用作默认模型的兜底来源 */
  bases: readonly KnowledgeBaseItem[];
  onOpenSettings: () => void;
  /** 创建成功（弹窗已请求关闭）后刷新列表 */
  onCreated: () => void | Promise<void>;
}

export function CreateKbDialog({
  open,
  onOpenChange,
  needsLogin,
  bases,
  onOpenSettings,
  onCreated,
}: CreateKbDialogProps) {
  const formId = useId();
  const [newName, setNewName] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [remoteModels, setRemoteModels] = useState<RemoteModelItem[]>([]);
  const [modelsError, setModelsError] = useState(false);
  const [embeddingModelId, setEmbeddingModelId] = useState("");
  const [summaryModelId, setSummaryModelId] = useState("");
  const [showModelConfig, setShowModelConfig] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [creatingKb, setCreatingKb] = useState(false);
  const prevOpenRef = useRef(false);
  const basesRef = useRef(bases);
  basesRef.current = bases;
  const needsLoginRef = useRef(needsLogin);
  needsLoginRef.current = needsLogin;

  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!justOpened) return;
    setCreateError(null);
    setNewName("");
    setNewDesc("");
    setShowModelConfig(false);
    setRemoteModels([]);
    setModelsError(false);

    const currentBases = basesRef.current;
    const fallbackEmbedding = currentBases.find((b) => b.embeddingModelId)?.embeddingModelId ?? "";
    const fallbackSummary = currentBases.find((b) => b.summaryModelId)?.summaryModelId ?? "";
    setEmbeddingModelId(fallbackEmbedding);
    setSummaryModelId(fallbackSummary);

    if (needsLoginRef.current) return;
    let cancelled = false;
    getPlatform()
      .then((p) => p.knowledgeRequest("GET", "/api/v1/models"))
      .then((json) => {
        if (cancelled) return;
        const models = mapModelItems(json);
        setRemoteModels(models);
        const firstEmbedding = models.find(isEmbeddingModel)?.id ?? fallbackEmbedding;
        const firstSummary = models.find(isSummaryModel)?.id ?? fallbackSummary;
        if (firstEmbedding) setEmbeddingModelId((prev) => prev || firstEmbedding);
        if (firstSummary) setSummaryModelId((prev) => prev || firstSummary);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        console.warn("[knowledge] 获取 Primind 模型列表失败", e);
        setModelsError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const embeddingOptions = useMemo(
    () => remoteModels.filter(isEmbeddingModel).map((m) => ({ value: m.id, label: m.name })),
    [remoteModels],
  );
  const summaryOptions = useMemo(
    () => remoteModels.filter(isSummaryModel).map((m) => ({ value: m.id, label: m.name })),
    [remoteModels],
  );

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (creatingKb) return;
    const trimmedName = newName.trim();
    if (!trimmedName) return;
    setCreateError(null);
    setCreatingKb(true);
    try {
      const p = await getPlatform();
      const body: Record<string, unknown> = {
        name: trimmedName,
        description: newDesc.trim(),
        type: "document",
        chunking_config: {
          chunk_size: 512,
          chunk_overlap: 80,
          separators: [...DEFAULT_SEPARATORS],
        },
      };
      if (embeddingModelId.trim()) body.embedding_model_id = embeddingModelId.trim();
      if (summaryModelId.trim()) body.summary_model_id = summaryModelId.trim();
      await p.knowledgeRequest("POST", "/api/v1/knowledge-bases", body);
      onOpenChange(false);
      await onCreated();
    } catch (e) {
      setCreateError(errorMessage(e, tCreate.createFailed));
    } finally {
      setCreatingKb(false);
    }
  };

  return (
    <GlassDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !creatingKb) onOpenChange(false);
      }}
    >
      <GlassDialogContent>
        <GlassDialogTitle>{tCreate.title}</GlassDialogTitle>
        <GlassDialogDescription>{tCreate.description}</GlassDialogDescription>

        {needsLogin ? (
          <div className="mt-4 flex flex-col gap-4">
            <SettingsAlert tone="neutral" message={tCreate.loginRequired} />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className={settingsButtonClass}
              >
                {tCreate.cancel}
              </button>
              <button
                type="button"
                onClick={() => {
                  onOpenChange(false);
                  onOpenSettings();
                }}
                className={settingsPrimaryButtonClass}
              >
                <Icon name="settings" size="sm" />
                <span>{t.settingsAction}</span>
              </button>
            </div>
          </div>
        ) : (
          <>
            {createError && <SettingsAlert message={createError} className="mt-4" />}

            <form className="mt-4 space-y-3.5" onSubmit={(e) => void handleSubmit(e)}>
              <div>
                <label
                  htmlFor={`${formId}-kb-name`}
                  className="mb-1.5 block text-xs font-medium text-muted"
                >
                  {tCreate.nameLabel}
                </label>
                <input
                  id={`${formId}-kb-name`}
                  type="text"
                  required
                  autoComplete="off"
                  disabled={creatingKb}
                  value={newName}
                  onChange={(e) => {
                    setCreateError(null);
                    setNewName(e.target.value);
                  }}
                  placeholder={tCreate.namePlaceholder}
                  className={settingsInputClass}
                />
              </div>

              <div>
                <label
                  htmlFor={`${formId}-kb-desc`}
                  className="mb-1.5 block text-xs font-medium text-muted"
                >
                  {tCreate.descriptionLabel}
                </label>
                <textarea
                  id={`${formId}-kb-desc`}
                  rows={3}
                  disabled={creatingKb}
                  value={newDesc}
                  onChange={(e) => {
                    setCreateError(null);
                    setNewDesc(e.target.value);
                  }}
                  placeholder={tCreate.descriptionPlaceholder}
                  className={cn(settingsInputClass, "resize-none")}
                />
              </div>

              {modelsError && (
                <p role="status" className="text-2xs leading-relaxed text-muted">
                  {tCreate.modelsLoadFailed}
                </p>
              )}

              {(embeddingOptions.length > 0 || summaryOptions.length > 0) && (
                <div className="pt-0.5">
                  <button
                    type="button"
                    disabled={creatingKb}
                    aria-expanded={showModelConfig}
                    aria-controls={`${formId}-model-config`}
                    onClick={() => setShowModelConfig((v) => !v)}
                    className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-muted transition-colors hover:text-fg"
                  >
                    <Icon name={showModelConfig ? "chevron-down" : "chevron-right"} size="xs" />
                    <span>{tCreate.advancedToggle}</span>
                  </button>

                  {showModelConfig && (
                    <div id={`${formId}-model-config`} className="mt-2.5 space-y-3">
                      {embeddingOptions.length > 0 && (
                        <div>
                          <label
                            htmlFor={`${formId}-emb-model`}
                            className="mb-1.5 block text-xs font-medium text-muted"
                          >
                            {tCreate.embeddingModelLabel}
                          </label>
                          <SettingsSelect
                            id={`${formId}-emb-model`}
                            aria-label={tCreate.embeddingModelLabel}
                            value={embeddingModelId || embeddingOptions[0]?.value || ""}
                            onValueChange={setEmbeddingModelId}
                            options={embeddingOptions}
                            disabled={creatingKb}
                            wrapperClassName="w-full"
                            className="w-full"
                          />
                        </div>
                      )}
                      {summaryOptions.length > 0 && (
                        <div>
                          <label
                            htmlFor={`${formId}-sum-model`}
                            className="mb-1.5 block text-xs font-medium text-muted"
                          >
                            {tCreate.summaryModelLabel}
                          </label>
                          <SettingsSelect
                            id={`${formId}-sum-model`}
                            aria-label={tCreate.summaryModelLabel}
                            value={summaryModelId || summaryOptions[0]?.value || ""}
                            onValueChange={setSummaryModelId}
                            options={summaryOptions}
                            disabled={creatingKb}
                            wrapperClassName="w-full"
                            className="w-full"
                          />
                        </div>
                      )}
                      <p className="text-2xs text-muted">{tCreate.modelAutoHint}</p>
                    </div>
                  )}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={creatingKb}
                  onClick={() => onOpenChange(false)}
                  className={settingsButtonClass}
                >
                  {tCreate.cancel}
                </button>
                <button
                  type="submit"
                  disabled={creatingKb || !newName.trim()}
                  className={settingsPrimaryButtonClass}
                >
                  <Icon
                    name={creatingKb ? "loader" : "plus"}
                    size="sm"
                    className={cn(creatingKb && "session-spinner")}
                  />
                  <span>{creatingKb ? tCreate.submitting : tCreate.submit}</span>
                </button>
              </div>
            </form>
          </>
        )}
      </GlassDialogContent>
    </GlassDialog>
  );
}

import React, { useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Eye,
  FileDiff,
  FileSpreadsheet,
  FileUp,
  FolderArchive,
  Link2,
  RotateCcw,
  Search,
  Trash2,
} from 'lucide-react';
import type {
  AppSettings,
  DanmuInspectionPayload,
  IptvRawMeta,
  ParsedDanmuItem,
} from '../types/danmu';
import {
  detectDanmuFileFormatAndReview,
  formatSeconds,
  serializeReviewedDanmuInOriginalFormat,
  triggerBrowserDownload,
} from '../lib/danmuFormats';
import type { OriginalDanmuFileFormat } from '../lib/danmuFormats';
import {
  applyLocalPatchToItems,
  buildAnnotationFileName,
  buildReviewPatchDocumentFromMatchedRows,
  matchPatchToDanmuItems,
  normalizeStemForPairing,
  parseReviewPatchFile,
  REVIEW_PATCH_FORMAT,
  serializeMultiReviewPatchesToSummaryXlsx,
  serializeReviewPatchToXlsx,
} from '../lib/reviewPatch';
import type {
  LocalRevisionOperation,
  MatchedPatchRow,
  ReviewPatchDocument,
} from '../lib/reviewPatch';

interface ReviewPatchViewProps {
  settings: AppSettings;
  onPreviewFile: (payload: DanmuInspectionPayload) => void;
  onActiveStatusChange?: (status: { label: string; running: boolean } | null) => void;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

interface LoadedDanmuSource {
  id: string;
  fileName: string;
  normalizedStem: string;
  originalFormat: OriginalDanmuFileFormat;
  formatLabel: string;
  rawText: string;
  items: ParsedDanmuItem[];
  iptvMeta?: IptvRawMeta;
  alreadyReviewed: boolean;
}

interface PatchTaskItem {
  id: string;
  patchFileName: string;
  doc: ReviewPatchDocument;
  normalizedStem: string;
  boundDanmuId: string | null;
  matchedRows: MatchedPatchRow[];
  status: 'unpaired' | 'ready' | 'applied';
  exportedFileName?: string;
  exportedContent?: string;
  exportedMimeType?: string;
  exportedPatchDoc?: ReviewPatchDocument | null;
  lastAppliedSummary?: {
    kept: number;
    modified: number;
    deleted: number;
    restored: number;
    annotated: number;
  };
}

type PatchRowFilter = 'all' | 'modify' | 'delete' | 'restore' | 'keep' | 'unmatched';
type TaskQueueFilter = 'all' | 'ready' | 'applied' | 'unpaired';

const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const QUICK_REPLY_PRESETS = ['已核实修改', '确认删除', '误删已恢复', '保留原文'];

function buildUnboundRows(doc: ReviewPatchDocument): MatchedPatchRow[] {
  return doc.entries.map((entry) => ({
    entryId: entry.entryId,
    entry,
    matchStatus: 'unmatched',
    targetIndex: -1,
    enabled: true,
    operation:
      entry.action === 'delete'
        ? 'delete'
        : entry.action === 'modify'
          ? 'modify'
          : 'keep',
    editedText:
      entry.action === 'modify'
        ? entry.modifiedText || entry.originalText
        : entry.originalText,
    editedNote: entry.note,
  }));
}

function findAutoMatchDanmu(
  doc: ReviewPatchDocument,
  patchFileName: string,
  sources: LoadedDanmuSource[]
): LoadedDanmuSource | null {
  if (sources.length === 0) return null;

  const exact = sources.find(
    (s) =>
      s.fileName === doc.reviewedFileName ||
      s.fileName === doc.sourceFileName
  );
  if (exact) return exact;

  const docStems = new Set(
    [
      normalizeStemForPairing(doc.sourceFileName),
      normalizeStemForPairing(doc.reviewedFileName),
      normalizeStemForPairing(patchFileName),
    ].filter(Boolean)
  );
  const byStem = sources.find((s) => docStems.has(s.normalizedStem));
  if (byStem) return byStem;

  if (doc.code && doc.code.trim()) {
    const code = doc.code.trim();
    const byCode = sources.find((s) => s.iptvMeta?.code?.trim() === code);
    if (byCode) return byCode;
  }

  if (sources.length === 1) return sources[0];

  return null;
}

export const ReviewPatchView: React.FC<ReviewPatchViewProps> = ({
  settings,
  onPreviewFile,
  onActiveStatusChange,
  onNotify,
}) => {
  const [danmuSources, setDanmuSources] = useState<LoadedDanmuSource[]>([]);
  const [tasks, setTasks] = useState<PatchTaskItem[]>([]);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);

  const [queueFilter, setQueueFilter] = useState<TaskQueueFilter>('all');
  const [rowFilter, setRowFilter] = useState<PatchRowFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedContextId, setExpandedContextId] = useState<string | null>(
    null
  );
  const [activeNoteEntryId, setActiveNoteEntryId] = useState<string | null>(
    null
  );
  const [isDragOver, setIsDragOver] = useState(false);

  const unifiedInputRef = useRef<HTMLInputElement | null>(null);
  const patchOnlyInputRef = useRef<HTMLInputElement | null>(null);
  const danmuOnlyInputRef = useRef<HTMLInputElement | null>(null);

  const activeTask = useMemo(
    () => tasks.find((t) => t.id === activeTaskId) || tasks[0] || null,
    [tasks, activeTaskId]
  );

  const boundDanmu = useMemo(() => {
    if (!activeTask?.boundDanmuId) return null;
    return danmuSources.find((s) => s.id === activeTask.boundDanmuId) || null;
  }, [activeTask, danmuSources]);

  const queueSummary = useMemo(() => {
    let applied = 0;
    let ready = 0;
    let unpaired = 0;
    for (const t of tasks) {
      if (t.status === 'applied') applied++;
      else if (t.status === 'ready') ready++;
      else unpaired++;
    }
    return { total: tasks.length, applied, ready, unpaired };
  }, [tasks]);

  const filteredTasks = useMemo(() => {
    if (queueFilter === 'all') return tasks;
    return tasks.filter((t) => t.status === queueFilter);
  }, [tasks, queueFilter]);

  useEffect(() => {
    if (!onActiveStatusChange) return;
    if (tasks.length === 0) {
      onActiveStatusChange(null);
      return;
    }
    onActiveStatusChange({
      label: `${queueSummary.applied}/${queueSummary.total}`,
      running: false,
    });
  }, [
    tasks.length,
    queueSummary.applied,
    queueSummary.total,
    onActiveStatusChange,
  ]);

  useEffect(() => {
    setExpandedContextId(null);
    setActiveNoteEntryId(null);
  }, [activeTaskId]);

  const handleImportMixedFiles = async (fileList: FileList | File[] | null) => {
    if (!fileList || fileList.length === 0) return;
    const rawFiles = Array.from(fileList);

    const newDanmuSources: LoadedDanmuSource[] = [];
    const newPatchDocs: Array<{
      patchFileName: string;
      doc: ReviewPatchDocument;
    }> = [];
    const errors: string[] = [];

    const ingestSingleFile = async (name: string, buffer: ArrayBuffer) => {
      const cleanName = name.split(/[\\/]/).pop() || name;
      if (
        !cleanName ||
        cleanName.startsWith('._') ||
        cleanName.startsWith('__MACOSX')
      )
        return;
      const lower = cleanName.toLowerCase();

      if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
        const parsed = parseReviewPatchFile(cleanName, buffer);
        if (parsed.error) {
          errors.push(parsed.error);
          return;
        }
        for (const doc of parsed.docs) {
          newPatchDocs.push({ patchFileName: cleanName, doc });
        }
        return;
      }

      if (
        lower.endsWith('.json') ||
        lower.endsWith('.xml') ||
        lower.endsWith('.txt')
      ) {
        const text = new TextDecoder('utf-8').decode(buffer);
        if (lower.endsWith('.json')) {
          try {
            const obj = JSON.parse(text.trim());
            if (
              obj &&
              obj.format === REVIEW_PATCH_FORMAT &&
              Array.isArray(obj.entries)
            ) {
              newPatchDocs.push({
                patchFileName: cleanName,
                doc: obj as ReviewPatchDocument,
              });
              return;
            }
          } catch {
            // Fall through to danmu detector
          }
        }

        const detected = detectDanmuFileFormatAndReview(cleanName, text);
        if (detected.validationError) {
          errors.push(`${cleanName}：${detected.validationError}`);
          return;
        }
        if (detected.items.length === 0) {
          errors.push(`${cleanName}：未解析到有效弹幕条目`);
          return;
        }
        newDanmuSources.push({
          id: `dm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          fileName: cleanName,
          normalizedStem: normalizeStemForPairing(cleanName),
          originalFormat: detected.originalFormat,
          formatLabel: detected.formatLabel,
          rawText: text,
          items: detected.items,
          iptvMeta: detected.iptvMeta,
          alreadyReviewed: detected.alreadyReviewed,
        });
      }
    };

    for (const file of rawFiles) {
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.zip')) {
        try {
          const zip = await JSZip.loadAsync(await file.arrayBuffer());
          const entries = Object.values(zip.files).filter((zf) => !zf.dir);
          const hasPerFilePatches = entries.some((zf) => {
            const base = (zf.name.split(/[\\/]/).pop() || '').toLowerCase();
            return (
              (base.endsWith('.xlsx') || base.endsWith('.xls')) &&
              !base.startsWith('00_') &&
              !base.includes('汇总表')
            );
          });

          for (const zf of entries) {
            const base = zf.name.split(/[\\/]/).pop() || '';
            if (
              hasPerFilePatches &&
              (base.startsWith('00_') || base.includes('汇总表')) &&
              (base.toLowerCase().endsWith('.xlsx') ||
                base.toLowerCase().endsWith('.xls'))
            ) {
              continue;
            }
            const buf = await zf.async('arraybuffer');
            await ingestSingleFile(zf.name, buf);
          }
        } catch (err) {
          errors.push(
            `解压「${file.name}」失败：${err instanceof Error ? err.message : '未知错误'}`
          );
        }
      } else {
        const buf = await file.arrayBuffer();
        await ingestSingleFile(file.name, buf);
      }
    }

    const mergedSources = [...danmuSources];
    for (const src of newDanmuSources) {
      const idx = mergedSources.findIndex((x) => x.fileName === src.fileName);
      if (idx >= 0) mergedSources[idx] = src;
      else mergedSources.push(src);
    }

    const updatedExistingTasks = tasks.map((task) => {
      if (task.boundDanmuId) {
        const existingBound = mergedSources.find(
          (s) => s.id === task.boundDanmuId
        );
        if (existingBound) return task;
      }
      const auto = findAutoMatchDanmu(
        task.doc,
        task.patchFileName,
        mergedSources
      );
      if (auto) {
        return {
          ...task,
          boundDanmuId: auto.id,
          matchedRows: matchPatchToDanmuItems(auto.items, task.doc),
          status: 'ready' as const,
        };
      }
      return task;
    });

    const appendedTasks: PatchTaskItem[] = [];
    for (const item of newPatchDocs) {
      const auto = findAutoMatchDanmu(
        item.doc,
        item.patchFileName,
        mergedSources
      );
      const matchedRows = auto
        ? matchPatchToDanmuItems(auto.items, item.doc)
        : buildUnboundRows(item.doc);
      appendedTasks.push({
        id: `pt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        patchFileName: item.patchFileName,
        doc: item.doc,
        normalizedStem: normalizeStemForPairing(
          item.doc.sourceFileName || item.patchFileName
        ),
        boundDanmuId: auto?.id || null,
        matchedRows,
        status: auto ? 'ready' : 'unpaired',
      });
    }

    const nextTasks = [...updatedExistingTasks, ...appendedTasks];
    setDanmuSources(mergedSources);
    setTasks(nextTasks);

    if (appendedTasks.length > 0) {
      setActiveTaskId(appendedTasks[0].id);
    } else if (!activeTaskId && nextTasks.length > 0) {
      setActiveTaskId(nextTasks[0].id);
    }

    if (newDanmuSources.length > 0 || newPatchDocs.length > 0) {
      const parts: string[] = [];
      if (newDanmuSources.length > 0)
        parts.push(`${newDanmuSources.length} 个目标弹幕文件`);
      if (newPatchDocs.length > 0)
        parts.push(`${newPatchDocs.length} 份批注变更表`);
      const errNote =
        errors.length > 0 ? `（另有 ${errors.length} 个文件未能识别）` : '';
      onNotify(`已导入 ${parts.join('、')} 并自动完成匹配${errNote}`, 'success');
    } else if (errors.length > 0) {
      onNotify(errors[0], 'error');
    }
  };

  const handleBindDanmuSource = (taskId: string, danmuId: string) => {
    const source = danmuSources.find((s) => s.id === danmuId) || null;
    setTasks((prev) =>
      prev.map((t) => {
        if (t.id !== taskId) return t;
        if (!source) {
          return {
            ...t,
            boundDanmuId: null,
            matchedRows: buildUnboundRows(t.doc),
            status: 'unpaired',
          };
        }
        return {
          ...t,
          boundDanmuId: source.id,
          matchedRows: matchPatchToDanmuItems(source.items, t.doc),
          status: 'ready',
          exportedContent: undefined,
          exportedFileName: undefined,
          exportedPatchDoc: undefined,
        };
      })
    );
  };

  const updateRowInActiveTask = (
    entryId: string,
    updater: (row: MatchedPatchRow) => MatchedPatchRow
  ) => {
    if (!activeTask) return;
    setTasks((prev) =>
      prev.map((t) => {
        if (t.id !== activeTask.id) return t;
        return {
          ...t,
          status: t.boundDanmuId ? 'ready' : 'unpaired',
          matchedRows: t.matchedRows.map((r) =>
            r.entryId === entryId ? updater(r) : r
          ),
        };
      })
    );
  };

  const handleToggleAllVisible = (enable: boolean) => {
    if (!activeTask) return;
    const visibleIds = new Set(filteredRows.map((r) => r.entryId));
    setTasks((prev) =>
      prev.map((t) => {
        if (t.id !== activeTask.id) return t;
        return {
          ...t,
          matchedRows: t.matchedRows.map((r) =>
            visibleIds.has(r.entryId) ? { ...r, enabled: enable } : r
          ),
        };
      })
    );
  };

  const handleResetActiveTask = () => {
    if (!activeTask) return;
    const nextRows = boundDanmu
      ? matchPatchToDanmuItems(boundDanmu.items, activeTask.doc)
      : buildUnboundRows(activeTask.doc);
    setTasks((prev) =>
      prev.map((t) =>
        t.id === activeTask.id
          ? {
              ...t,
              matchedRows: nextRows,
              status: boundDanmu ? 'ready' : 'unpaired',
            }
          : t
      )
    );
    onNotify('已还原为批注变更表初始匹配状态', 'info');
  };

  const handlePreviewRevised = (seekTime?: number) => {
    if (!activeTask || !boundDanmu) {
      onNotify('请先绑定对应的目标弹幕文件后再预览', 'error');
      return;
    }
    const applied = applyLocalPatchToItems(
      boundDanmu.items,
      activeTask.matchedRows
    );
    const rawFmt =
      boundDanmu.originalFormat === 'iptv-raw-v1'
        ? 'iptv-raw-v1'
        : boundDanmu.originalFormat === 'bili-xml'
          ? 'xml'
          : 'json';
    onPreviewFile({
      title:
        boundDanmu.iptvMeta?.title ||
        boundDanmu.fileName.replace(/\.[^/.]+$/, ''),
      subtitle: `${boundDanmu.iptvMeta?.episode || boundDanmu.fileName}（局部修订预览）`,
      fileName: boundDanmu.fileName,
      sourceLabel: boundDanmu.iptvMeta?.source,
      rawText: boundDanmu.rawText,
      rawFormat: rawFmt,
      items: applied.items,
      iptvMeta: boundDanmu.iptvMeta,
      initialSeekTime: seekTime,
      originTab: 'patch',
    });
  };

  const handleApplyAndExport = () => {
    if (!activeTask || !boundDanmu) {
      onNotify('请先为该批注变更表绑定对应的目标弹幕文件', 'error');
      return;
    }

    const applied = applyLocalPatchToItems(
      boundDanmu.items,
      activeTask.matchedRows
    );

    const serialized = serializeReviewedDanmuInOriginalFormat({
      originalFileName: boundDanmu.fileName,
      originalRawText: boundDanmu.rawText,
      originalFormat: boundDanmu.originalFormat,
      items: applied.items,
      iptvConfig: settings.iptvConfig,
    });

    triggerBrowserDownload(
      serialized.content,
      serialized.fileName,
      serialized.mimeType
    );

    const updatedPatchDoc = buildReviewPatchDocumentFromMatchedRows({
      sourceFileName: activeTask.doc.sourceFileName || boundDanmu.fileName,
      reviewedFileName: serialized.fileName,
      originalFormat: boundDanmu.originalFormat,
      code: boundDanmu.iptvMeta?.code || activeTask.doc.code,
      title: boundDanmu.iptvMeta?.title || activeTask.doc.title,
      episode: boundDanmu.iptvMeta?.episode || activeTask.doc.episode,
      totalCount: boundDanmu.items.length,
      keptCount: applied.items.length,
      rows: activeTask.matchedRows,
      reviewedAt: serialized.reviewedAt,
    });

    let annotationFileName: string | null = null;
    if (updatedPatchDoc) {
      const xlsxBytes = serializeReviewPatchToXlsx(updatedPatchDoc);
      annotationFileName = buildAnnotationFileName(serialized.fileName);
      const blob = new Blob([xlsxBytes.buffer as ArrayBuffer], {
        type: XLSX_MIME,
      });
      window.setTimeout(() => {
        triggerBrowserDownload(blob, annotationFileName!, XLSX_MIME);
      }, 260);
    }

    setTasks((prev) =>
      prev.map((t) =>
        t.id === activeTask.id
          ? {
              ...t,
              status: 'applied',
              exportedFileName: serialized.fileName,
              exportedContent: serialized.content,
              exportedMimeType: serialized.mimeType,
              exportedPatchDoc: updatedPatchDoc,
              lastAppliedSummary: {
                kept: applied.items.length,
                modified: applied.summary.modified,
                deleted: applied.summary.deleted,
                restored: applied.summary.restored,
                annotated: applied.summary.annotated,
              },
            }
          : t
      )
    );

    const attachMsg = annotationFileName
      ? `，并附带更新后的批注变更表「${annotationFileName}」`
      : '';
    onNotify(
      `已应用局部修订并导出「${serialized.fileName}」（改 ${applied.summary.modified} / 删 ${applied.summary.deleted} / 恢复 ${applied.summary.restored}）${attachMsg}`,
      'success'
    );
  };

  const handleExportAllZip = async () => {
    const pairableTasks = tasks.filter((t) => t.boundDanmuId);
    if (pairableTasks.length === 0) {
      onNotify('当前没有已配对目标弹幕文件的修订任务', 'info');
      return;
    }

    const zip = new JSZip();
    const patchDocs: ReviewPatchDocument[] = [];
    const updatedTasksMap = new Map<string, Partial<PatchTaskItem>>();

    for (const task of pairableTasks) {
      const src = danmuSources.find((s) => s.id === task.boundDanmuId);
      if (!src) continue;

      let content = task.exportedContent;
      let fileName = task.exportedFileName;
      let mimeType = task.exportedMimeType;
      let patchDoc = task.exportedPatchDoc;

      if (!content || !fileName || task.status !== 'applied') {
        const applied = applyLocalPatchToItems(src.items, task.matchedRows);
        const serialized = serializeReviewedDanmuInOriginalFormat({
          originalFileName: src.fileName,
          originalRawText: src.rawText,
          originalFormat: src.originalFormat,
          items: applied.items,
          iptvConfig: settings.iptvConfig,
        });
        content = serialized.content;
        fileName = serialized.fileName;
        mimeType = serialized.mimeType;
        patchDoc = buildReviewPatchDocumentFromMatchedRows({
          sourceFileName: task.doc.sourceFileName || src.fileName,
          reviewedFileName: serialized.fileName,
          originalFormat: src.originalFormat,
          code: src.iptvMeta?.code || task.doc.code,
          title: src.iptvMeta?.title || task.doc.title,
          episode: src.iptvMeta?.episode || task.doc.episode,
          totalCount: src.items.length,
          keptCount: applied.items.length,
          rows: task.matchedRows,
          reviewedAt: serialized.reviewedAt,
        });

        updatedTasksMap.set(task.id, {
          status: 'applied',
          exportedFileName: fileName,
          exportedContent: content,
          exportedMimeType: mimeType,
          exportedPatchDoc: patchDoc,
          lastAppliedSummary: {
            kept: applied.items.length,
            modified: applied.summary.modified,
            deleted: applied.summary.deleted,
            restored: applied.summary.restored,
            annotated: applied.summary.annotated,
          },
        });
      }

      zip.file(fileName, content);
      if (patchDoc) {
        patchDocs.push(patchDoc);
        const xlsxBytes = serializeReviewPatchToXlsx(patchDoc);
        zip.file(buildAnnotationFileName(fileName), xlsxBytes);
      }
    }

    if (updatedTasksMap.size > 0) {
      setTasks((prev) =>
        prev.map((t) => {
          const upd = updatedTasksMap.get(t.id);
          return upd ? { ...t, ...upd } : t;
        })
      );
    }

    const dateStamp = new Date().toISOString().slice(0, 10);
    if (patchDocs.length >= 2) {
      const summaryBytes = serializeMultiReviewPatchesToSummaryXlsx(patchDocs);
      zip.file(`00_审核批注变更汇总表_${dateStamp}.xlsx`, summaryBytes);
    }

    const blob = await zip.generateAsync({ type: 'blob' });
    const zipName = `局部修订弹幕_${dateStamp}.zip`;
    triggerBrowserDownload(blob, zipName, 'application/zip');
    onNotify(
      `已打包导出 ${pairableTasks.length} 个局部修订弹幕文件及 ${patchDocs.length} 份批注变更表（${zipName}）`,
      'success'
    );
  };

  const activeStats = useMemo(() => {
    if (!activeTask) return null;
    let enabled = 0;
    let modify = 0;
    let del = 0;
    let restore = 0;
    let keep = 0;
    let unmatched = 0;
    for (const r of activeTask.matchedRows) {
      if (r.matchStatus === 'unmatched') unmatched++;
      if (r.enabled) enabled++;
      if (r.operation === 'modify') modify++;
      else if (r.operation === 'delete') del++;
      else if (r.operation === 'restore') restore++;
      else keep++;
    }
    return {
      total: activeTask.matchedRows.length,
      enabled,
      modify,
      del,
      restore,
      keep,
      unmatched,
    };
  }, [activeTask]);

  const filteredRows = useMemo(() => {
    if (!activeTask) return [];
    const q = searchQuery.trim().toLowerCase();
    return activeTask.matchedRows.filter((r) => {
      if (rowFilter === 'unmatched' && r.matchStatus !== 'unmatched')
        return false;
      if (
        rowFilter !== 'all' &&
        rowFilter !== 'unmatched' &&
        r.operation !== rowFilter
      ) {
        return false;
      }
      if (!q) return true;
      return (
        r.entry.originalText.toLowerCase().includes(q) ||
        r.editedText.toLowerCase().includes(q) ||
        r.editedNote.toLowerCase().includes(q) ||
        formatSeconds(r.entry.time).includes(q)
      );
    });
  }, [activeTask, rowFilter, searchQuery]);

  const getContextWindow = (row: MatchedPatchRow): ParsedDanmuItem[] => {
    if (!boundDanmu || boundDanmu.items.length === 0) return [];
    if (row.targetIndex >= 0) {
      const start = Math.max(0, row.targetIndex - 2);
      const end = Math.min(boundDanmu.items.length, row.targetIndex + 3);
      return boundDanmu.items.slice(start, end);
    }
    let nearestIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < boundDanmu.items.length; i++) {
      const d = Math.abs(boundDanmu.items[i].time - row.entry.time);
      if (d < bestDiff) {
        bestDiff = d;
        nearestIdx = i;
      }
    }
    const start = Math.max(0, nearestIdx - 2);
    const end = Math.min(boundDanmu.items.length, nearestIdx + 3);
    return boundDanmu.items.slice(start, end);
  };

  const getOperationChoices = (
    row: MatchedPatchRow
  ): Array<{ op: LocalRevisionOperation; label: string }> => {
    if (!boundDanmu) {
      return [
        { op: 'modify', label: '修改' },
        { op: 'delete', label: '删除' },
        { op: 'keep', label: '保留' },
      ];
    }
    if (row.matchStatus === 'absent_already_deleted') {
      return [
        { op: 'delete', label: '保持删除' },
        { op: 'restore', label: '恢复插回' },
      ];
    }
    if (row.matchStatus === 'unmatched') {
      return [
        { op: 'keep', label: '跳过' },
        { op: 'restore', label: '按时插入' },
      ];
    }
    return [
      { op: 'modify', label: '修改' },
      { op: 'delete', label: '删除' },
      {
        op: 'keep',
        label:
          row.matchStatus === 'matched_already_modified' ? '还原原文' : '保留',
      },
    ];
  };

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        if (!isDragOver) setIsDragOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragOver(false);
        void handleImportMixedFiles(e.dataTransfer.files);
      }}
      className="flex flex-col h-full min-h-0 relative"
    >
      {/* Hidden File Inputs */}
      <input
        ref={unifiedInputRef}
        type="file"
        accept=".xlsx,.xls,.json,.xml,.txt,.zip"
        multiple
        onChange={(e) => {
          void handleImportMixedFiles(e.target.files);
          e.target.value = '';
        }}
        className="hidden"
      />
      <input
        ref={patchOnlyInputRef}
        type="file"
        accept=".xlsx,.xls,.json,.zip"
        multiple
        onChange={(e) => {
          void handleImportMixedFiles(e.target.files);
          e.target.value = '';
        }}
        className="hidden"
      />
      <input
        ref={danmuOnlyInputRef}
        type="file"
        accept=".json,.xml,.txt,.zip"
        multiple
        onChange={(e) => {
          void handleImportMixedFiles(e.target.files);
          e.target.value = '';
        }}
        className="hidden"
      />

      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800">
        {/* Left Queue Rail */}
        <aside className="lg:col-span-3 flex flex-col min-h-0 bg-slate-50/60 dark:bg-[#0D131F]">
          <div className="p-4 border-b border-slate-200 dark:border-slate-800 space-y-3 shrink-0">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                批注修订队列
              </h2>
              {(tasks.length > 0 || danmuSources.length > 0) && (
                <button
                  type="button"
                  onClick={() => {
                    setTasks([]);
                    setDanmuSources([]);
                    setActiveTaskId(null);
                    onNotify('已清空批注局部修订列表', 'info');
                  }}
                  className="text-xs text-slate-500 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                >
                  清空
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => unifiedInputRef.current?.click()}
              className={`w-full h-10 px-3 text-xs font-medium text-white rounded-lg inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap cursor-pointer ${
                isDragOver
                  ? 'bg-blue-700 ring-2 ring-blue-400/50'
                  : 'bg-blue-600 hover:bg-blue-700'
              }`}
            >
              <FileUp className="w-4 h-4 shrink-0" />
              导入弹幕 + 批注表 / ZIP 包
            </button>

            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => patchOnlyInputRef.current?.click()}
                className="h-8 px-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md inline-flex items-center justify-center gap-1 whitespace-nowrap cursor-pointer"
              >
                <FileSpreadsheet className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                仅导批注表
              </button>
              <button
                type="button"
                onClick={() => danmuOnlyInputRef.current?.click()}
                className="h-8 px-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md inline-flex items-center justify-center gap-1 whitespace-nowrap cursor-pointer"
              >
                <FileDiff className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
                仅导弹幕
              </button>
            </div>

            {tasks.length > 0 && (
              <div className="space-y-2 pt-0.5">
                <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums flex items-center justify-between">
                  <span>
                    批注表{' '}
                    <strong className="text-slate-800 dark:text-slate-200 font-mono">
                      {tasks.length}
                    </strong>
                    {' · '}弹幕源{' '}
                    <strong className="text-slate-800 dark:text-slate-200 font-mono">
                      {danmuSources.length}
                    </strong>
                  </span>
                  {queueSummary.applied > 0 && (
                    <span className="text-emerald-600 dark:text-emerald-400 font-medium font-mono">
                      已导出 {queueSummary.applied}
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-4 gap-0.5 p-0.5 bg-slate-200/70 dark:bg-slate-800/80 rounded-lg text-[11px]">
                  {(
                    [
                      { id: 'all', label: `全部` },
                      { id: 'ready', label: `待应用` },
                      { id: 'applied', label: `已导出` },
                      { id: 'unpaired', label: `待绑定` },
                    ] as Array<{ id: TaskQueueFilter; label: string }>
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setQueueFilter(item.id)}
                      className={`py-1 rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                        queueFilter === item.id
                          ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white font-medium shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Task List */}
          <div className="flex-1 overflow-y-auto divide-y divide-slate-200/70 dark:divide-slate-800/70">
            {tasks.length === 0 ? (
              <div className="p-6 text-center space-y-2 text-xs text-slate-500 dark:text-slate-400">
                <FileDiff className="w-7 h-7 text-slate-300 dark:text-slate-700 mx-auto" />
                <p className="font-medium text-slate-700 dark:text-slate-300">
                  {danmuSources.length > 0
                    ? `已载入 ${danmuSources.length} 个弹幕文件，等待批注表`
                    : '暂无待修订的批注变更表'}
                </p>
                <p className="leading-relaxed">
                  直接拖入审核导出的 ZIP 包，或同时选择弹幕文件与「_审核批注变更.xlsx」即可自动配对。
                </p>
              </div>
            ) : filteredTasks.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-400">
                当前状态下没有修订任务
              </div>
            ) : (
              filteredTasks.map((task) => {
                const isSelected = task.id === activeTask?.id;
                const matchedSrc = danmuSources.find(
                  (s) => s.id === task.boundDanmuId
                );
                const unmatchedCount = task.matchedRows.filter(
                  (r) => r.matchStatus === 'unmatched'
                ).length;

                return (
                  <div
                    key={task.id}
                    onClick={() => setActiveTaskId(task.id)}
                    className={`px-4 py-3 cursor-pointer transition-colors ${
                      isSelected
                        ? 'bg-blue-50/90 dark:bg-blue-950/35'
                        : 'hover:bg-white dark:hover:bg-slate-900/50'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div
                          className={`text-[13px] font-medium truncate ${
                            isSelected
                              ? 'text-blue-700 dark:text-blue-300'
                              : 'text-slate-900 dark:text-slate-100'
                          }`}
                          title={task.doc.sourceFileName || task.patchFileName}
                        >
                          {task.doc.sourceFileName || task.patchFileName}
                        </div>

                        <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 truncate">
                          {matchedSrc ? (
                            <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
                              <Link2 className="w-3 h-3 shrink-0" />
                              <span className="truncate">
                                {matchedSrc.fileName}
                              </span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400">
                              <AlertCircle className="w-3 h-3 shrink-0" />
                              未匹配目标弹幕
                            </span>
                          )}
                        </div>

                        <div className="mt-1 text-xs tabular-nums flex flex-wrap items-center gap-2">
                          {task.status === 'applied' ? (
                            <span className="text-emerald-600 dark:text-emerald-400 font-medium inline-flex items-center gap-1">
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              已局部修订
                            </span>
                          ) : task.status === 'ready' ? (
                            <span className="text-blue-600 dark:text-blue-400 font-medium">
                              待应用
                            </span>
                          ) : (
                            <span className="text-amber-600 dark:text-amber-400">
                              待绑定
                            </span>
                          )}
                          <span className="text-slate-400 font-mono">
                            {task.matchedRows.length} 条
                            {matchedSrc && unmatchedCount > 0
                              ? ` · 未命中 ${unmatchedCount}`
                              : ''}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-0.5 shrink-0">
                        {task.status === 'applied' && task.exportedContent && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              const outFileName =
                                task.exportedFileName ||
                                task.doc.reviewedFileName;
                              triggerBrowserDownload(
                                task.exportedContent!,
                                outFileName,
                                task.exportedMimeType ||
                                  'application/json;charset=utf-8'
                              );
                              if (task.exportedPatchDoc) {
                                const xlsxBytes = serializeReviewPatchToXlsx(
                                  task.exportedPatchDoc
                                );
                                const annName =
                                  buildAnnotationFileName(outFileName);
                                const blob = new Blob(
                                  [xlsxBytes.buffer as ArrayBuffer],
                                  { type: XLSX_MIME }
                                );
                                window.setTimeout(() => {
                                  triggerBrowserDownload(
                                    blob,
                                    annName,
                                    XLSX_MIME
                                  );
                                }, 260);
                                onNotify(
                                  `已重新下载「${outFileName}」及批注变更表「${annName}」`,
                                  'success'
                                );
                              }
                            }}
                            title="重新下载修订后的弹幕文件"
                            className="p-1.5 text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 rounded cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            const remaining = tasks.filter(
                              (x) => x.id !== task.id
                            );
                            setTasks(remaining);
                            if (activeTaskId === task.id) {
                              setActiveTaskId(remaining[0]?.id || null);
                            }
                          }}
                          title="移除此任务"
                          className="p-1.5 text-slate-400 hover:text-red-600 dark:hover:text-red-400 rounded cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Bottom Batch Export Footer */}
          {tasks.some((t) => t.boundDanmuId) && (
            <div className="p-3.5 border-t border-slate-200 dark:border-slate-800 shrink-0">
              <button
                type="button"
                onClick={() => void handleExportAllZip()}
                className="w-full h-9 px-3 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-100 dark:hover:bg-emerald-950/70 rounded-lg inline-flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <FolderArchive className="w-4 h-4 shrink-0" />
                批量应用并打包 ZIP ({tasks.filter((t) => t.boundDanmuId).length})
              </button>
            </div>
          )}
        </aside>

        {/* Right Local Revision Workbench */}
        <section className="lg:col-span-9 flex flex-col min-h-0 bg-white dark:bg-[#111827]">
          {!activeTask || !activeStats ? (
            <div className="flex-1 flex items-center justify-center p-8">
              <div
                className={`max-w-xl w-full p-10 border border-dashed rounded-xl text-center space-y-5 transition-colors ${
                  isDragOver
                    ? 'border-blue-500 bg-blue-50/40 dark:bg-blue-950/20'
                    : 'border-slate-300 dark:border-slate-700 bg-slate-50/40 dark:bg-slate-900/20'
                }`}
              >
                <FileDiff className="w-9 h-9 text-blue-600 dark:text-blue-400 mx-auto" />
                <div className="space-y-2">
                  <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                    导入批注变更表，聚焦差异局部修订
                  </h1>
                  <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed">
                    自动识别 <span className="font-mono">_审核批注变更.xlsx</span> 与对应弹幕文件（支持直接拖入 ZIP 压缩包），只展示删改与批注条目，快速完成二审修改、误删恢复与无损导出。
                  </p>
                </div>

                {/* Flat typographic workflow strip (no nested card sandwiches) */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-3 border-t border-slate-200 dark:border-slate-800 text-left text-xs">
                  <div className="space-y-1">
                    <div className="font-semibold text-slate-900 dark:text-slate-100">
                      01. 拖入 ZIP 或文件对
                    </div>
                    <p className="text-slate-500 dark:text-slate-400 leading-relaxed">
                      自动解包并按文件名或媒资 code 配对每集弹幕与批注表。
                    </p>
                  </div>
                  <div className="space-y-1">
                    <div className="font-semibold text-slate-900 dark:text-slate-100">
                      02. 聚焦变更逐条复核
                    </div>
                    <p className="text-slate-500 dark:text-slate-400 leading-relaxed">
                      一键切换修改、删除、恢复插回，随时展开邻近上下文或大屏预览。
                    </p>
                  </div>
                  <div className="space-y-1">
                    <div className="font-semibold text-slate-900 dark:text-slate-100">
                      03. 原格式无损导出
                    </div>
                    <p className="text-slate-500 dark:text-slate-400 leading-relaxed">
                      保留原格式导出成片，并同步生成最新批注变更表便于团队交接。
                    </p>
                  </div>
                </div>

                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => unifiedInputRef.current?.click()}
                    className="h-10 px-5 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-2 whitespace-nowrap cursor-pointer"
                  >
                    <FileUp className="w-4 h-4" />
                    导入弹幕文件 + 批注表（或 ZIP）
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <>
              {/* Header Bar */}
              <div className="px-6 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0D131F] shrink-0 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <h1 className="text-base font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {activeTask.patchFileName}
                      </h1>
                      {activeTask.doc.code && (
                        <span className="text-xs font-mono text-slate-600 dark:text-slate-300">
                          · code {activeTask.doc.code}
                        </span>
                      )}
                      {activeTask.status === 'applied' && (
                        <span className="text-xs font-medium text-emerald-600 dark:text-emerald-400">
                          · 已应用修订
                        </span>
                      )}
                    </div>

                    {/* Bound Danmu File Selector */}
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="text-slate-500 dark:text-slate-400 shrink-0">
                        目标弹幕：
                      </span>
                      <select
                        value={activeTask.boundDanmuId || ''}
                        onChange={(e) =>
                          handleBindDanmuSource(activeTask.id, e.target.value)
                        }
                        aria-label="选择目标弹幕文件"
                        className={`h-8 px-2.5 text-xs rounded-lg border max-w-xs truncate cursor-pointer ${
                          boundDanmu
                            ? 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100'
                            : 'bg-amber-50 dark:bg-amber-950/40 border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300'
                        }`}
                      >
                        <option value="">-- 请选择或导入目标弹幕文件 --</option>
                        {danmuSources.map((src) => (
                          <option key={src.id} value={src.id}>
                            {src.fileName} ({src.formatLabel} · {src.items.length}
                            条)
                          </option>
                        ))}
                      </select>
                      {!boundDanmu && (
                        <button
                          type="button"
                          onClick={() => danmuOnlyInputRef.current?.click()}
                          className="h-8 px-3 text-xs font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 hover:bg-blue-100 dark:hover:bg-blue-950/60 rounded-lg whitespace-nowrap cursor-pointer"
                        >
                          立即导入弹幕
                        </button>
                      )}
                      {boundDanmu && (
                        <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                          {boundDanmu.formatLabel} · 共{' '}
                          {boundDanmu.items.length.toLocaleString()} 条
                          {boundDanmu.alreadyReviewed ? ' · 已审核版' : ' · 原始版'}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Primary Actions */}
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {boundDanmu && (
                      <button
                        type="button"
                        onClick={() => handlePreviewRevised()}
                        className="h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                      >
                        <Eye className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                        预览修订效果
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={handleResetActiveTask}
                      className="h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      重置匹配
                    </button>

                    <button
                      type="button"
                      onClick={handleApplyAndExport}
                      disabled={!boundDanmu}
                      className={`h-9 px-4 text-xs font-semibold rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap transition-colors ${
                        boundDanmu
                          ? 'text-white bg-blue-600 hover:bg-blue-700 cursor-pointer'
                          : 'text-slate-400 bg-slate-200 dark:bg-slate-800 cursor-not-allowed'
                      }`}
                    >
                      <Check className="w-4 h-4" />
                      应用修订并导出 ({activeStats.enabled}/{activeStats.total})
                    </button>
                  </div>
                </div>

                {/* Filter & Search Toolbar */}
                <div className="pt-2.5 border-t border-slate-200/80 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="搜索原文、修订内容或批注…"
                        className="h-8 pl-8 pr-3 w-56 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/25 focus:border-blue-600"
                      />
                    </div>

                    <div className="inline-flex items-center p-0.5 bg-slate-200/70 dark:bg-slate-800 rounded-lg text-xs">
                      {(
                        [
                          { id: 'all', label: `全部 ${activeStats.total}` },
                          { id: 'modify', label: `修改 ${activeStats.modify}` },
                          { id: 'delete', label: `删除 ${activeStats.del}` },
                          { id: 'restore', label: `恢复 ${activeStats.restore}` },
                          {
                            id: 'keep',
                            label: `保留/批注 ${activeStats.keep}`,
                          },
                          {
                            id: 'unmatched',
                            label: `未命中 ${activeStats.unmatched}`,
                          },
                        ] as Array<{ id: PatchRowFilter; label: string }>
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setRowFilter(tab.id)}
                          className={`px-2.5 py-1 rounded-md transition-colors whitespace-nowrap shrink-0 tabular-nums cursor-pointer ${
                            rowFilter === tab.id
                              ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white font-medium shadow-xs'
                              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => handleToggleAllVisible(true)}
                      className="text-slate-600 dark:text-slate-300 hover:text-blue-600 dark:hover:text-blue-400 cursor-pointer"
                    >
                      全选启用
                    </button>
                    <span className="text-slate-300 dark:text-slate-700">|</span>
                    <button
                      type="button"
                      onClick={() => handleToggleAllVisible(false)}
                      className="text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                    >
                      取消全选
                    </button>
                  </div>
                </div>
              </div>

              {/* Focused Local Revision Table */}
              <div className="flex-1 overflow-y-auto">
                <table className="w-full text-left border-collapse">
                  <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
                    <tr>
                      <th className="w-11 px-4 py-2.5 font-medium">应用</th>
                      <th className="w-28 py-2.5 font-mono font-medium">
                        时间点 / 定位
                      </th>
                      <th className="w-44 py-2.5 font-medium">局部操作</th>
                      <th className="py-2.5 font-medium">原弹幕与局部修订</th>
                      <th className="w-64 py-2.5 font-medium">
                        审核批注（可直接补充）
                      </th>
                      <th className="w-24 px-4 py-2.5 text-right font-medium">
                        上下文
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                    {filteredRows.length === 0 ? (
                      <tr>
                        <td
                          colSpan={6}
                          className="py-16 text-center text-sm text-slate-400"
                        >
                          当前筛选条件下没有变更条目
                        </td>
                      </tr>
                    ) : (
                      filteredRows.map((row) => {
                        const isContextOpen =
                          expandedContextId === row.entryId;
                        const opChoices = getOperationChoices(row);
                        const isNoteFocused = activeNoteEntryId === row.entryId;

                        return (
                          <React.Fragment key={row.entryId}>
                            <tr
                              className={`align-top transition-colors ${
                                !row.enabled
                                  ? 'opacity-55 bg-slate-50/60 dark:bg-slate-900/30'
                                  : row.operation === 'delete'
                                    ? 'bg-red-50/35 dark:bg-red-950/15'
                                    : row.operation === 'modify'
                                      ? 'bg-blue-50/30 dark:bg-blue-950/15'
                                      : row.operation === 'restore'
                                        ? 'bg-emerald-50/35 dark:bg-emerald-950/15'
                                        : 'hover:bg-slate-50/70 dark:hover:bg-slate-900/40'
                              }`}
                            >
                              {/* Enable Checkbox */}
                              <td className="px-4 py-3.5">
                                <input
                                  type="checkbox"
                                  checked={row.enabled}
                                  onChange={(e) =>
                                    updateRowInActiveTask(row.entryId, (r) => ({
                                      ...r,
                                      enabled: e.target.checked,
                                    }))
                                  }
                                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600 mt-0.5 cursor-pointer"
                                />
                              </td>

                              {/* Time + Match Status */}
                              <td className="py-3.5 pr-2">
                                <button
                                  type="button"
                                  disabled={!boundDanmu}
                                  onClick={() =>
                                    handlePreviewRevised(row.entry.time)
                                  }
                                  title={
                                    boundDanmu
                                      ? '在大屏预览查看该时间点修订后效果'
                                      : undefined
                                  }
                                  className={`font-mono text-xs tabular-nums font-medium ${
                                    boundDanmu
                                      ? 'text-blue-600 dark:text-blue-400 hover:underline cursor-pointer'
                                      : 'text-slate-700 dark:text-slate-300'
                                  }`}
                                >
                                  {formatSeconds(row.entry.time)}
                                </button>
                                <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                                  #{row.entry.index}
                                </div>
                                <div className="mt-1 text-[11px]">
                                  {!boundDanmu ? (
                                    <span className="text-slate-400">
                                      待绑定文件
                                    </span>
                                  ) : row.matchStatus === 'matched_original' ? (
                                    <span className="text-emerald-600 dark:text-emerald-400">
                                      命中原文
                                    </span>
                                  ) : row.matchStatus ===
                                    'matched_already_modified' ? (
                                    <span className="text-blue-600 dark:text-blue-400">
                                      已生效 · 可二改
                                    </span>
                                  ) : row.matchStatus ===
                                    'absent_already_deleted' ? (
                                    <span className="text-amber-600 dark:text-amber-400">
                                      已删 · 可恢复
                                    </span>
                                  ) : (
                                    <span className="text-red-600 dark:text-red-400">
                                      未命中条目
                                    </span>
                                  )}
                                </div>
                              </td>

                              {/* Fast Segmented Operation Control */}
                              <td className="py-3.5 pr-3">
                                <div className="inline-flex items-center p-0.5 bg-slate-100 dark:bg-slate-800 rounded-lg border border-slate-200/80 dark:border-slate-700/70 text-xs">
                                  {opChoices.map((choice) => {
                                    const active = row.operation === choice.op;
                                    return (
                                      <button
                                        key={choice.op}
                                        type="button"
                                        onClick={() => {
                                          updateRowInActiveTask(
                                            row.entryId,
                                            (r) => ({
                                              ...r,
                                              enabled: true,
                                              operation: choice.op,
                                              editedText:
                                                choice.op === 'restore' &&
                                                !r.editedText.trim()
                                                  ? r.entry.originalText
                                                  : r.editedText,
                                            })
                                          );
                                        }}
                                        className={`px-2 py-1 rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                                          active
                                            ? choice.op === 'delete'
                                              ? 'bg-red-600 text-white font-medium'
                                              : choice.op === 'restore'
                                                ? 'bg-emerald-600 text-white font-medium'
                                                : choice.op === 'modify'
                                                  ? 'bg-blue-600 text-white font-medium'
                                                  : 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white font-medium shadow-xs'
                                            : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                                        }`}
                                      >
                                        {choice.label}
                                      </button>
                                    );
                                  })}
                                </div>
                              </td>

                              {/* Original vs Editable Target Content */}
                              <td className="py-3.5 pr-3 space-y-2 min-w-[260px]">
                                <div className="text-[13px] leading-relaxed text-slate-500 dark:text-slate-400 flex items-baseline gap-1.5">
                                  <span className="text-xs shrink-0">原文：</span>
                                  <span
                                    className={
                                      row.operation === 'delete'
                                        ? 'line-through text-red-500 dark:text-red-400'
                                        : row.operation === 'modify'
                                          ? 'line-through text-slate-400'
                                          : 'text-slate-900 dark:text-slate-100'
                                    }
                                  >
                                    {row.entry.originalText || '（空）'}
                                  </span>
                                </div>

                                {(row.operation === 'modify' ||
                                  row.operation === 'restore') && (
                                  <div className="flex items-center gap-2">
                                    <span className="text-xs text-blue-600 dark:text-blue-400 shrink-0 font-medium">
                                      {row.operation === 'restore'
                                        ? '插回：'
                                        : '改为：'}
                                    </span>
                                    <input
                                      type="text"
                                      value={row.editedText}
                                      onChange={(e) =>
                                        updateRowInActiveTask(
                                          row.entryId,
                                          (r) => ({
                                            ...r,
                                            enabled: true,
                                            editedText: e.target.value,
                                          })
                                        )
                                      }
                                      placeholder="输入修订后的弹幕文案…"
                                      className="flex-1 h-8 px-2.5 text-sm bg-white dark:bg-slate-900 border border-blue-300 dark:border-blue-800 rounded-md text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600/25 focus:border-blue-600"
                                    />
                                  </div>
                                )}
                              </td>

                              {/* Editable Annotation Note with Quick Reply Presets */}
                              <td className="py-3.5 pr-3 space-y-1.5">
                                <input
                                  type="text"
                                  value={row.editedNote}
                                  onFocus={() =>
                                    setActiveNoteEntryId(row.entryId)
                                  }
                                  onChange={(e) =>
                                    updateRowInActiveTask(row.entryId, (r) => ({
                                      ...r,
                                      editedNote: e.target.value,
                                    }))
                                  }
                                  placeholder="添加或补充复核批注…"
                                  className="w-full h-8 px-2.5 text-xs bg-amber-50/50 dark:bg-amber-950/20 border border-amber-200/80 dark:border-amber-900/50 rounded-md text-slate-800 dark:text-slate-200 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-amber-500/30"
                                />
                                {isNoteFocused && (
                                  <div className="flex flex-wrap gap-1">
                                    {QUICK_REPLY_PRESETS.map((preset) => (
                                      <button
                                        key={preset}
                                        type="button"
                                        onMouseDown={(e) => {
                                          e.preventDefault();
                                          updateRowInActiveTask(
                                            row.entryId,
                                            (r) => ({
                                              ...r,
                                              editedNote: r.editedNote.trim()
                                                ? `${r.editedNote.trim()}；${preset}`
                                                : preset,
                                            })
                                          );
                                        }}
                                        className="px-1.5 py-0.5 text-[11px] text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 hover:bg-amber-100 dark:hover:bg-amber-950/70 rounded cursor-pointer"
                                      >
                                        + {preset}
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </td>

                              {/* Context Toggle */}
                              <td className="px-4 py-3.5 text-right">
                                {boundDanmu ? (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedContextId(
                                        isContextOpen ? null : row.entryId
                                      )
                                    }
                                    className="h-8 px-2.5 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-0.5 whitespace-nowrap cursor-pointer"
                                  >
                                    上下文
                                    {isContextOpen ? (
                                      <ChevronUp className="w-3.5 h-3.5" />
                                    ) : (
                                      <ChevronDown className="w-3.5 h-3.5" />
                                    )}
                                  </button>
                                ) : (
                                  <span className="text-xs text-slate-300 dark:text-slate-700">
                                    --
                                  </span>
                                )}
                              </td>
                            </tr>

                            {/* Expandable Surrounding Timeline Context */}
                            {isContextOpen && boundDanmu && (
                              <tr className="bg-slate-50/80 dark:bg-slate-900/60">
                                <td colSpan={6} className="px-6 py-3">
                                  <div className="text-xs text-slate-500 dark:text-slate-400 mb-2 font-medium">
                                    目标文件邻近时间轴上下文（±2 条）：
                                  </div>
                                  <div className="space-y-1">
                                    {getContextWindow(row).map(
                                      (ctxItem, idx) => {
                                        const isTarget =
                                          row.targetIndex >= 0 &&
                                          boundDanmu.items[row.targetIndex]
                                            ?.id === ctxItem.id &&
                                          boundDanmu.items[row.targetIndex]
                                            ?.time === ctxItem.time;
                                        return (
                                          <div
                                            key={`${ctxItem.id}-${idx}`}
                                            className={`flex items-center gap-3 px-3 py-1.5 rounded-md text-xs ${
                                              isTarget
                                                ? 'bg-blue-100/70 dark:bg-blue-950/50 text-blue-900 dark:text-blue-200 font-medium'
                                                : 'text-slate-600 dark:text-slate-400'
                                            }`}
                                          >
                                            <span className="font-mono tabular-nums w-14 shrink-0">
                                              {formatSeconds(ctxItem.time)}
                                            </span>
                                            <span className="text-[13px] truncate">
                                              {ctxItem.text}
                                            </span>
                                            {isTarget && (
                                              <span className="text-[11px] text-blue-600 dark:text-blue-300 ml-auto shrink-0">
                                                当前命中条目
                                              </span>
                                            )}
                                          </div>
                                        );
                                      }
                                    )}
                                  </div>
                                </td>
                              </tr>
                            )}
                          </React.Fragment>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
};

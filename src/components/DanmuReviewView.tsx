import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Download,
  Edit3,
  Eye,
  FileSpreadsheet,
  FileUp,
  FolderArchive,
  History,
  Keyboard,
  MessageSquarePlus,
  RotateCcw,
  Search,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  DanmuInspectionPayload,
  ParsedDanmuItem,
  PreviewSyncAction,
} from '../types/danmu';
import type { IncomingReviewFile } from '../App';
import {
  detectDanmuFileFormatAndReview,
  formatSeconds,
  serializeReviewedDanmuInOriginalFormat,
  triggerBrowserDownload,
} from '../lib/danmuFormats';
import type { DetectedDanmuFileInfo } from '../lib/danmuFormats';
import {
  buildAnnotationFileName,
  extractReviewPatchDocument,
  serializeMultiReviewPatchesToSummaryXlsx,
  serializeReviewPatchToXlsx,
} from '../lib/reviewPatch';
import type { ReviewPatchDocument } from '../lib/reviewPatch';
import {
  applyRowPatches,
  buildInitialReviewRows,
  clearPersistedReviewState,
  computeReviewRowStats,
  extractRowPatches,
  loadAutoAdvanceReviewPref,
  loadPersistedReviewState,
  saveAutoAdvanceReviewPref,
  savePersistedReviewState,
} from '../lib/reviewStore';
import type {
  ReviewDanmuRow,
  ReviewFileTask,
  ReviewVersionRecord,
} from '../lib/reviewStore';

interface DanmuReviewViewProps {
  settings: AppSettings;
  isActiveTab: boolean;
  incomingFile?: IncomingReviewFile | null;
  previewSyncAction?: PreviewSyncAction | null;
  onPreviewFile: (payload: DanmuInspectionPayload) => void;
  onActiveStatusChange?: (status: { label: string; running: boolean } | null) => void;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

type RowFilter = 'all' | 'unchanged' | 'modified' | 'deleted' | 'annotated';
type QueueFilter = 'all' | 'pending' | 'confirmed';

interface PendingImportCandidate {
  fileName: string;
  rawText: string;
  info: DetectedDanmuFileInfo;
}

const PAGE_SIZE_OPTIONS = [50, 100, 200, 500] as const;
const DEFAULT_PAGE_SIZE = 100;
const PAGE_SIZE_STORAGE_KEY = 'danmu_review_page_size';

function loadReviewPageSizePref(): number {
  try {
    const raw = window.localStorage.getItem(PAGE_SIZE_STORAGE_KEY);
    const num = Number(raw);
    if ((PAGE_SIZE_OPTIONS as readonly number[]).includes(num)) {
      return num;
    }
  } catch {
    // Ignore storage access errors
  }
  return DEFAULT_PAGE_SIZE;
}

const QUICK_NOTE_PRESETS = [
  '违规/低俗',
  '剧透内容',
  '错别字修正',
  '无关刷屏',
  '平台引流词',
  '需二审确认',
];

const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function formatTimeShort(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export const DanmuReviewView: React.FC<DanmuReviewViewProps> = ({
  settings,
  isActiveTab,
  incomingFile,
  previewSyncAction,
  onPreviewFile,
  onActiveStatusChange,
  onNotify,
}) => {
  const [files, setFiles] = useState<ReviewFileTask[]>([]);
  const [activeFileId, setActiveFileId] = useState<string | null>(null);
  const [autoAdvanceNext, setAutoAdvanceNext] = useState<boolean>(() =>
    loadAutoAdvanceReviewPref()
  );

  // Queue filter & drag visual state
  const [queueFilter, setQueueFilter] = useState<QueueFilter>('all');
  const [queueSearch, setQueueSearch] = useState('');
  const [isDragOver, setIsDragOver] = useState(false);

  // Active file filter, search, focus cursor, selection & pagination
  const [searchQuery, setSearchQuery] = useState('');
  const [rowFilter, setRowFilter] = useState<RowFilter>('all');
  const [pageSize, setPageSize] = useState<number>(() =>
    loadReviewPageSizePref()
  );
  const [page, setPage] = useState(1);
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null);
  const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(new Set());

  // Inline editing & annotation state
  const [editingRowId, setEditingRowId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const [annotatingRowId, setAnnotatingRowId] = useState<string | null>(null);
  const [annotatingText, setAnnotatingText] = useState('');

  // Side panels & modals
  const [showVersions, setShowVersions] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [reviewedImportPrompt, setReviewedImportPrompt] = useState<{
    reviewed: PendingImportCandidate[];
    unreviewed: PendingImportCandidate[];
    invalidCount: number;
  } | null>(null);
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false);
  const [nextFilePrompt, setNextFilePrompt] = useState<{
    completedFileName: string;
    savedFileName: string;
    annotationFileName?: string;
    keptCount: number;
    modifiedCount: number;
    deletedCount: number;
    annotatedCount: number;
    nextFileId: string;
    nextFileName: string;
    rememberAutoNext: boolean;
  } | null>(null);

  const hydratedRef = useRef(false);
  const lastIncomingNonceRef = useRef<number>(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const tableScrollRef = useRef<HTMLDivElement | null>(null);
  const rowRefsMap = useRef<Map<string, HTMLTableRowElement>>(new Map());

  // Hydrate review workbench state from IndexedDB on mount
  useEffect(() => {
    let cancelled = false;
    void loadPersistedReviewState().then((saved) => {
      if (cancelled) return;
      hydratedRef.current = true;
      if (saved && saved.files.length > 0) {
        setFiles((prev) => (prev.length > 0 ? prev : saved.files));
        setActiveFileId(
          (prev) => prev || saved.activeFileId || saved.files[0]?.id || null
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Auto-persist review files & version records to IndexedDB
  useEffect(() => {
    if (!hydratedRef.current) return;
    const timer = window.setTimeout(() => {
      void savePersistedReviewState(files, activeFileId);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [files, activeFileId]);

  const updateAutoAdvance = (nextVal: boolean) => {
    setAutoAdvanceNext(nextVal);
    saveAutoAdvanceReviewPref(nextVal);
  };

  // Report compact status text to top navigation
  useEffect(() => {
    if (!onActiveStatusChange) return;
    if (files.length === 0) {
      onActiveStatusChange(null);
      return;
    }
    const confirmed = files.filter((f) => f.status === 'confirmed').length;
    const pending = files.length - confirmed;
    onActiveStatusChange({
      label: pending > 0 ? `待审 ${pending}` : `已审 ${confirmed}`,
      running: false,
    });
  }, [files, onActiveStatusChange]);

  const activeFile = useMemo(
    () => files.find((f) => f.id === activeFileId) || null,
    [files, activeFileId]
  );

  // Reset per-file UI state when switching active file
  useEffect(() => {
    setSearchQuery('');
    setRowFilter('all');
    setPage(1);
    setFocusedRowId(null);
    setSelectedRowIds(new Set());
    setEditingRowId(null);
    setAnnotatingRowId(null);
    if (tableScrollRef.current) {
      tableScrollRef.current.scrollTop = 0;
    }
  }, [activeFileId]);

  const activeStats = useMemo(
    () => (activeFile ? computeReviewRowStats(activeFile.rows) : null),
    [activeFile]
  );

  const filteredQueueFiles = useMemo(() => {
    const q = queueSearch.trim().toLowerCase();
    return files.filter((f) => {
      if (queueFilter === 'confirmed' && f.status !== 'confirmed') return false;
      if (queueFilter === 'pending' && f.status === 'confirmed') return false;
      if (q) {
        const hay = `${f.fileName} ${f.savedFileName || ''} ${f.iptvMeta?.code || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [files, queueFilter, queueSearch]);

  const filteredRows = useMemo(() => {
    if (!activeFile) return [];
    const q = searchQuery.trim().toLowerCase();
    return activeFile.rows.filter((row) => {
      if (
        rowFilter === 'unchanged' &&
        (row.deleted || row.text !== row.originalText)
      ) {
        return false;
      }
      if (
        rowFilter === 'modified' &&
        (row.deleted || row.text === row.originalText)
      ) {
        return false;
      }
      if (rowFilter === 'deleted' && !row.deleted) {
        return false;
      }
      if (rowFilter === 'annotated' && !row.note.trim()) {
        return false;
      }
      if (q) {
        const hitText =
          row.text.toLowerCase().includes(q) ||
          row.originalText.toLowerCase().includes(q) ||
          row.note.toLowerCase().includes(q) ||
          formatSeconds(row.time).includes(q);
        if (!hitText) return false;
      }
      return true;
    });
  }, [activeFile, rowFilter, searchQuery]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pageRows = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return filteredRows.slice(start, start + pageSize);
  }, [filteredRows, safePage, pageSize]);

  const scrollTableToTop = useCallback(() => {
    requestAnimationFrame(() => {
      if (tableScrollRef.current) {
        tableScrollRef.current.scrollTop = 0;
      }
    });
  }, []);

  const goToPage = useCallback(
    (nextPage: number) => {
      const clamped = Math.max(1, Math.min(totalPages, nextPage));
      setPage(clamped);
      setFocusedRowId(null);
      scrollTableToTop();
    },
    [totalPages, scrollTableToTop]
  );

  const handlePageSizeChange = (nextSize: number) => {
    const currentStartIdx = (safePage - 1) * pageSize;
    const nextTotalPages = Math.max(1, Math.ceil(filteredRows.length / nextSize));
    const nextPage = Math.max(
      1,
      Math.min(nextTotalPages, Math.floor(currentStartIdx / nextSize) + 1)
    );
    setPageSize(nextSize);
    setPage(nextPage);
    setFocusedRowId(null);
    try {
      window.localStorage.setItem(PAGE_SIZE_STORAGE_KEY, String(nextSize));
    } catch {
      // Ignore storage access errors
    }
    scrollTableToTop();
  };

  const queueSummary = useMemo(() => {
    const confirmed = files.filter((f) => f.status === 'confirmed').length;
    const inProgress = files.filter((f) => f.status === 'in_progress').length;
    const pending = files.length - confirmed - inProgress;
    const progressPct =
      files.length > 0 ? Math.round((confirmed / files.length) * 100) : 0;
    return { total: files.length, confirmed, inProgress, pending, progressPct };
  }, [files]);

  const commitImportedCandidates = useCallback(
    (
      candidates: PendingImportCandidate[],
      skippedReviewedCount = 0,
      invalidCount = 0,
      focusNewFirst = false
    ) => {
      if (candidates.length === 0) {
        if (skippedReviewedCount > 0) {
          onNotify(
            `已自动剔除全部 ${skippedReviewedCount} 个已审核文件，无需重复审核`,
            'info'
          );
        } else {
          onNotify('未解析到有效弹幕文件（支持 JSON / XML）', 'error');
        }
        return;
      }

      const now = Date.now();
      const created: ReviewFileTask[] = candidates.map((c, idx) => ({
        id: `rev-${now}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
        fileName: c.fileName,
        originalFormat: c.info.originalFormat,
        formatLabel: c.info.formatLabel,
        originalRawText: c.rawText,
        iptvMeta: c.info.iptvMeta,
        originalItems: c.info.items,
        rows: buildInitialReviewRows(c.info.items),
        versions: [],
        status: 'pending',
        importedAt: now,
      }));

      setFiles((prev) => [...prev, ...created]);
      setActiveFileId((prev) => (focusNewFirst ? created[0].id : prev || created[0].id));

      const extraParts: string[] = [];
      if (skippedReviewedCount > 0)
        extraParts.push(`已剔除 ${skippedReviewedCount} 个已审核文件`);
      if (invalidCount > 0) extraParts.push(`跳过 ${invalidCount} 个无效文件`);
      onNotify(
        `已导入 ${created.length} 个待审核弹幕文件${extraParts.length > 0 ? `（${extraParts.join('，')}）` : ''}`,
        'success'
      );
    },
    [onNotify]
  );

  // Accept incoming file sent from Preview tab
  useEffect(() => {
    if (!incomingFile || incomingFile.nonce === lastIncomingNonceRef.current) return;
    lastIncomingNonceRef.current = incomingFile.nonce;

    const info = detectDanmuFileFormatAndReview(
      incomingFile.fileName,
      incomingFile.rawText
    );
    if (info.validationError || info.items.length === 0) {
      onNotify(info.validationError || '该文件未能解析为有效弹幕', 'error');
      return;
    }
    commitImportedCandidates(
      [{ fileName: incomingFile.fileName, rawText: incomingFile.rawText, info }],
      0,
      0,
      true
    );
  }, [incomingFile, commitImportedCandidates, onNotify]);

  // Sync edits/deletions performed in Preview back into the originating Review file
  const lastPreviewSyncNonceRef = useRef<number>(0);
  useEffect(() => {
    if (
      !previewSyncAction ||
      previewSyncAction.nonce === lastPreviewSyncNonceRef.current
    ) {
      return;
    }
    lastPreviewSyncNonceRef.current = previewSyncAction.nonce;

    setFiles((prev) =>
      prev.map((file) => {
        if (file.id !== previewSyncAction.fileId) return file;
        const targetRow = file.rows.find((r) => r.id === previewSyncAction.rowId);
        if (!targetRow) return file;

        const nextRows = file.rows.map((r) => {
          if (r.id !== previewSyncAction.rowId) return r;
          if (previewSyncAction.type === 'delete') {
            return { ...r, deleted: true };
          }
          if (previewSyncAction.type === 'restore') {
            return {
              ...r,
              deleted: false,
              text:
                previewSyncAction.text !== undefined
                  ? previewSyncAction.text
                  : r.text,
            };
          }
          return {
            ...r,
            text:
              previewSyncAction.text !== undefined
                ? previewSyncAction.text
                : r.text,
            deleted: false,
          };
        });

        const stats = computeReviewRowStats(nextRows);
        const nextVersionNum =
          file.versions.length > 0
            ? file.versions[file.versions.length - 1].versionNumber + 1
            : 1;
        const summary =
          previewSyncAction.type === 'delete'
            ? `预览端删除第 ${targetRow.index} 条弹幕：「${targetRow.text.slice(0, 16)}${targetRow.text.length > 16 ? '…' : ''}」`
            : previewSyncAction.type === 'restore'
              ? `预览端恢复第 ${targetRow.index} 条弹幕`
              : `预览端修改第 ${targetRow.index} 条弹幕：「${(previewSyncAction.text || '').slice(0, 18)}${(previewSyncAction.text || '').length > 18 ? '…' : ''}」`;

        const snapshot: ReviewVersionRecord = {
          id: `ver-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          versionNumber: nextVersionNum,
          timestamp: Date.now(),
          actionSummary: summary,
          modifiedCount: stats.modified,
          deletedCount: stats.deleted,
          annotatedCount: stats.annotated,
          patches: extractRowPatches(nextRows),
        };

        return {
          ...file,
          rows: nextRows,
          versions: [...file.versions, snapshot].slice(-80),
          status: 'in_progress',
        };
      })
    );
  }, [previewSyncAction]);

  const handleImportFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const reviewed: PendingImportCandidate[] = [];
    const unreviewed: PendingImportCandidate[] = [];
    let invalidCount = 0;

    for (const file of Array.from(fileList)) {
      try {
        const rawText = await file.text();
        const info = detectDanmuFileFormatAndReview(file.name, rawText);
        if (info.validationError || info.items.length === 0) {
          invalidCount++;
          continue;
        }
        const candidate: PendingImportCandidate = {
          fileName: file.name,
          rawText,
          info,
        };
        if (info.alreadyReviewed) {
          reviewed.push(candidate);
        } else {
          unreviewed.push(candidate);
        }
      } catch {
        invalidCount++;
      }
    }

    if (reviewed.length > 0) {
      setReviewedImportPrompt({ reviewed, unreviewed, invalidCount });
      return;
    }

    commitImportedCandidates(unreviewed, 0, invalidCount);
  };

  const mutateActiveFileWithVersion = useCallback(
    (
      mutator: (rows: ReviewDanmuRow[]) => ReviewDanmuRow[],
      actionSummary: string
    ) => {
      if (!activeFile) return;
      setFiles((prev) =>
        prev.map((file) => {
          if (file.id !== activeFile.id) return file;
          const nextRows = mutator(file.rows);
          const stats = computeReviewRowStats(nextRows);
          const nextVersionNum =
            file.versions.length > 0
              ? file.versions[file.versions.length - 1].versionNumber + 1
              : 1;
          const snapshot: ReviewVersionRecord = {
            id: `ver-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            versionNumber: nextVersionNum,
            timestamp: Date.now(),
            actionSummary,
            modifiedCount: stats.modified,
            deletedCount: stats.deleted,
            annotatedCount: stats.annotated,
            patches: extractRowPatches(nextRows),
          };
          const nextVersions = [...file.versions, snapshot].slice(-80);
          return {
            ...file,
            rows: nextRows,
            versions: nextVersions,
            status: 'in_progress',
          };
        })
      );
    },
    [activeFile]
  );

  const handleCommitRowEdit = (row: ReviewDanmuRow) => {
    const cleaned = editingText.trim();
    if (!cleaned) {
      onNotify('弹幕内容不能为空；如需移除请使用「删除」操作', 'error');
      return;
    }
    setEditingRowId(null);
    if (cleaned === row.text) return;
    mutateActiveFileWithVersion(
      (rows) =>
        rows.map((r) =>
          r.id === row.id ? { ...r, text: cleaned, deleted: false } : r
        ),
      `修改第 ${row.index} 条弹幕：「${cleaned.slice(0, 18)}${cleaned.length > 18 ? '…' : ''}」`
    );
  };

  const handleToggleDeleteRow = useCallback(
    (row: ReviewDanmuRow) => {
      const nextDeleted = !row.deleted;
      mutateActiveFileWithVersion(
        (rows) =>
          rows.map((r) =>
            r.id === row.id ? { ...r, deleted: nextDeleted } : r
          ),
        nextDeleted
          ? `删除第 ${row.index} 条弹幕：「${row.text.slice(0, 16)}${row.text.length > 16 ? '…' : ''}」`
          : `恢复第 ${row.index} 条弹幕`
      );
    },
    [mutateActiveFileWithVersion]
  );

  const handleRevertRow = useCallback(
    (row: ReviewDanmuRow) => {
      if (row.text === row.originalText && !row.deleted) return;
      mutateActiveFileWithVersion(
        (rows) =>
          rows.map((r) =>
            r.id === row.id
              ? { ...r, text: r.originalText, deleted: false }
              : r
          ),
        `还原第 ${row.index} 条弹幕为原始内容`
      );
    },
    [mutateActiveFileWithVersion]
  );

  const handleCommitRowNote = (row: ReviewDanmuRow, overrideNote?: string) => {
    const nextNote = (overrideNote !== undefined ? overrideNote : annotatingText).trim();
    setAnnotatingRowId(null);
    if (nextNote === row.note) return;
    mutateActiveFileWithVersion(
      (rows) => rows.map((r) => (r.id === row.id ? { ...r, note: nextNote } : r)),
      nextNote
        ? `批注第 ${row.index} 条：「${nextNote.slice(0, 18)}${nextNote.length > 18 ? '…' : ''}」`
        : `清空第 ${row.index} 条批注`
    );
  };

  const handleBulkDelete = (markDeleted: boolean) => {
    if (selectedRowIds.size === 0) return;
    const count = selectedRowIds.size;
    const idSet = new Set(selectedRowIds);
    mutateActiveFileWithVersion(
      (rows) =>
        rows.map((r) => (idSet.has(r.id) ? { ...r, deleted: markDeleted } : r)),
      markDeleted ? `批量删除 ${count} 条弹幕` : `批量恢复 ${count} 条弹幕`
    );
    setSelectedRowIds(new Set());
  };

  const handleBulkQuickNote = (presetNote: string) => {
    if (selectedRowIds.size === 0) return;
    const count = selectedRowIds.size;
    const idSet = new Set(selectedRowIds);
    mutateActiveFileWithVersion(
      (rows) =>
        rows.map((r) => (idSet.has(r.id) ? { ...r, note: presetNote } : r)),
      `批量批注 ${count} 条弹幕：「${presetNote}」`
    );
    setSelectedRowIds(new Set());
  };

  const handleUndoLastStep = useCallback(() => {
    if (!activeFile || activeFile.versions.length === 0) return;
    const prevVersion =
      activeFile.versions.length >= 2
        ? activeFile.versions[activeFile.versions.length - 2]
        : null;
    const restoredRows = prevVersion
      ? applyRowPatches(activeFile.originalItems, prevVersion.patches)
      : buildInitialReviewRows(activeFile.originalItems);

    setFiles((prev) =>
      prev.map((file) => {
        if (file.id !== activeFile.id) return file;
        const nextVersions = file.versions.slice(0, -1);
        return {
          ...file,
          rows: restoredRows,
          versions: nextVersions,
          status: nextVersions.length > 0 ? 'in_progress' : 'pending',
        };
      })
    );
    onNotify('已撤销上一步审核操作', 'info');
  }, [activeFile, onNotify]);

  const handleRestoreVersion = (version: ReviewVersionRecord) => {
    if (!activeFile) return;
    const restoredRows = applyRowPatches(
      activeFile.originalItems,
      version.patches
    );
    mutateActiveFileWithVersion(
      () => restoredRows,
      `回滚至版本 v${version.versionNumber}`
    );
    onNotify(`已回滚到版本 v${version.versionNumber}`, 'info');
  };

  // Launch active file (current edited non-deleted state) directly into Preview stage
  const handlePreviewActiveFile = useCallback(
    (seekTime?: number) => {
      if (!activeFile) return;
      const keptItems: ParsedDanmuItem[] = activeFile.rows
        .filter((r) => !r.deleted && r.text.trim() !== '')
        .map((r) => ({
          id: r.id,
          time: r.time,
          mode: r.mode,
          color: r.color,
          colorHex: r.colorHex,
          uid: r.uid,
          text: r.text.trim(),
        }));
      const rawFmt =
        activeFile.originalFormat === 'iptv-raw-v1'
          ? 'iptv-raw-v1'
          : activeFile.originalFormat === 'bili-xml'
            ? 'xml'
            : 'json';

      onPreviewFile({
        title:
          activeFile.iptvMeta?.title ||
          activeFile.fileName.replace(/\.[^/.]+$/, ''),
        subtitle: activeFile.iptvMeta?.episode || activeFile.fileName,
        fileName: activeFile.fileName,
        sourceLabel: activeFile.iptvMeta?.source,
        animeId: activeFile.iptvMeta?.anime_id,
        commentId: activeFile.iptvMeta?.episode_id,
        rawText: activeFile.originalRawText,
        rawFormat: rawFmt,
        items: keptItems,
        iptvMeta: activeFile.iptvMeta,
        initialSeekTime: seekTime,
        originTab: 'review',
        originFileId: activeFile.id,
      });
    },
    [activeFile, onPreviewFile]
  );

  // Scroll focused row smoothly into view
  useEffect(() => {
    if (!focusedRowId) return;
    const el = rowRefsMap.current.get(focusedRowId);
    if (el) {
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [focusedRowId]);

  // High-speed reviewer keyboard navigation & actions
  useEffect(() => {
    if (
      !isActiveTab ||
      !activeFile ||
      reviewedImportPrompt ||
      cancelConfirmOpen ||
      nextFilePrompt
    ) {
      return;
    }

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTyping =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      // Ctrl/Cmd + Z works even if nothing focused (when not actively typing in input)
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !isTyping) {
        e.preventDefault();
        handleUndoLastStep();
        return;
      }

      if (isTyping || editingRowId || annotatingRowId) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === '/') {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (e.key === '?') {
        e.preventDefault();
        setShowShortcuts((v) => !v);
        return;
      }
      if (e.key === 'Escape' && showShortcuts) {
        setShowShortcuts(false);
        return;
      }
      if (e.key === 'ArrowLeft') {
        if (safePage > 1) {
          e.preventDefault();
          goToPage(safePage - 1);
        }
        return;
      }
      if (e.key === 'ArrowRight') {
        if (safePage < totalPages) {
          e.preventDefault();
          goToPage(safePage + 1);
        }
        return;
      }

      if (pageRows.length === 0) return;

      const curIdx = focusedRowId
        ? pageRows.findIndex((r) => r.id === focusedRowId)
        : -1;
      const focusedRow = curIdx >= 0 ? pageRows[curIdx] : null;

      if (e.key === 'ArrowDown' || e.key.toLowerCase() === 'j') {
        e.preventDefault();
        if (curIdx === -1) {
          setFocusedRowId(pageRows[0].id);
        } else if (curIdx + 1 < pageRows.length) {
          setFocusedRowId(pageRows[curIdx + 1].id);
        } else if (safePage < totalPages) {
          const nextStart = safePage * pageSize;
          const nextRow = filteredRows[nextStart];
          setPage(safePage + 1);
          if (nextRow) setFocusedRowId(nextRow.id);
          scrollTableToTop();
        }
        return;
      }

      if (e.key === 'ArrowUp' || e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (curIdx === -1) {
          setFocusedRowId(pageRows[pageRows.length - 1].id);
        } else if (curIdx > 0) {
          setFocusedRowId(pageRows[curIdx - 1].id);
        } else if (safePage > 1) {
          const prevLast = (safePage - 1) * pageSize - 1;
          const prevRow = filteredRows[prevLast];
          setPage(safePage - 1);
          if (prevRow) setFocusedRowId(prevRow.id);
        }
        return;
      }

      if (!focusedRow) return;

      if (e.key === 'Enter' || e.key.toLowerCase() === 'e') {
        if (!focusedRow.deleted) {
          e.preventDefault();
          setEditingRowId(focusedRow.id);
          setEditingText(focusedRow.text);
        }
        return;
      }

      if (e.key.toLowerCase() === 'd' || e.key === 'Backspace') {
        e.preventDefault();
        const wasDeleted = focusedRow.deleted;
        handleToggleDeleteRow(focusedRow);
        // When marking a row deleted during rapid review, advance cursor to next row automatically
        if (!wasDeleted && curIdx + 1 < pageRows.length) {
          setFocusedRowId(pageRows[curIdx + 1].id);
        }
        return;
      }

      if (e.key.toLowerCase() === 'n') {
        e.preventDefault();
        setAnnotatingRowId(focusedRow.id);
        setAnnotatingText(focusedRow.note);
        return;
      }

      if (e.key.toLowerCase() === 'r') {
        e.preventDefault();
        handleRevertRow(focusedRow);
        return;
      }

      if (e.key.toLowerCase() === 'p') {
        e.preventDefault();
        handlePreviewActiveFile(focusedRow.time);
        return;
      }

      if (e.key === ' ') {
        e.preventDefault();
        setSelectedRowIds((prev) => {
          const next = new Set(prev);
          if (next.has(focusedRow.id)) next.delete(focusedRow.id);
          else next.add(focusedRow.id);
          return next;
        });
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isActiveTab,
    activeFile,
    reviewedImportPrompt,
    cancelConfirmOpen,
    nextFilePrompt,
    editingRowId,
    annotatingRowId,
    showShortcuts,
    safePage,
    totalPages,
    pageSize,
    pageRows,
    filteredRows,
    focusedRowId,
    goToPage,
    scrollTableToTop,
    handleUndoLastStep,
    handleToggleDeleteRow,
    handleRevertRow,
    handlePreviewActiveFile,
  ]);

  const findNextUnreviewedFile = (
    list: ReviewFileTask[],
    currentId: string
  ): ReviewFileTask | null => {
    const idx = list.findIndex((f) => f.id === currentId);
    if (idx === -1) {
      return list.find((f) => f.status !== 'confirmed') || null;
    }
    for (let i = idx + 1; i < list.length; i++) {
      if (list[i].status !== 'confirmed') return list[i];
    }
    for (let i = 0; i < idx; i++) {
      if (list[i].status !== 'confirmed') return list[i];
    }
    return null;
  };

  const downloadAnnotationForTask = (
    task: ReviewFileTask,
    options?: { delayMs?: number; reviewedAt?: string }
  ): string | null => {
    const patchDoc = extractReviewPatchDocument(task, options?.reviewedAt);
    if (!patchDoc) return null;
    const xlsxBytes = serializeReviewPatchToXlsx(patchDoc);
    const annotationName = buildAnnotationFileName(
      task.savedFileName || task.fileName
    );
    const blob = new Blob([xlsxBytes.buffer as ArrayBuffer], {
      type: XLSX_MIME,
    });
    if (options?.delayMs && options.delayMs > 0) {
      window.setTimeout(() => {
        triggerBrowserDownload(blob, annotationName, XLSX_MIME);
      }, options.delayMs);
    } else {
      triggerBrowserDownload(blob, annotationName, XLSX_MIME);
    }
    return annotationName;
  };

  const handleConfirmReview = () => {
    if (!activeFile) return;
    const stats = computeReviewRowStats(activeFile.rows);
    const keptItems: ParsedDanmuItem[] = activeFile.rows
      .filter((r) => !r.deleted && r.text.trim() !== '')
      .map((r) => ({
        id: r.id,
        time: r.time,
        mode: r.mode,
        color: r.color,
        colorHex: r.colorHex,
        uid: r.uid,
        text: r.text.trim(),
      }));

    const serialized = serializeReviewedDanmuInOriginalFormat({
      originalFileName: activeFile.fileName,
      originalRawText: activeFile.originalRawText,
      originalFormat: activeFile.originalFormat,
      items: keptItems,
      iptvConfig: settings.iptvConfig,
    });

    triggerBrowserDownload(
      serialized.content,
      serialized.fileName,
      serialized.mimeType
    );

    const confirmedTaskSnapshot: ReviewFileTask = {
      ...activeFile,
      status: 'confirmed',
      savedFileName: serialized.fileName,
      confirmedAt: Date.now(),
      confirmedContent: serialized.content,
      confirmedMimeType: serialized.mimeType,
    };

    const annotationFileName = downloadAnnotationForTask(confirmedTaskSnapshot, {
      delayMs: 260,
      reviewedAt: serialized.reviewedAt,
    });

    const updatedList: ReviewFileTask[] = files.map((file) => {
      if (file.id !== activeFile.id) return file;
      const nextVersionNum =
        file.versions.length > 0
          ? file.versions[file.versions.length - 1].versionNumber + 1
          : 1;
      const confirmVersion: ReviewVersionRecord = {
        id: `ver-confirm-${Date.now()}`,
        versionNumber: nextVersionNum,
        timestamp: Date.now(),
        actionSummary: `确认审核并保存（保留 ${keptItems.length} 条，修改 ${stats.modified}，删除 ${stats.deleted}，批注 ${stats.annotated}）`,
        modifiedCount: stats.modified,
        deletedCount: stats.deleted,
        annotatedCount: stats.annotated,
        patches: extractRowPatches(file.rows),
      };
      return {
        ...confirmedTaskSnapshot,
        versions: [...file.versions, confirmVersion].slice(-80),
      };
    });

    setFiles(updatedList);

    const annotationSuffix = annotationFileName
      ? `，并已附带批注变更表「${annotationFileName}」`
      : '';

    const nextFile = findNextUnreviewedFile(updatedList, activeFile.id);
    if (nextFile) {
      if (autoAdvanceNext) {
        setActiveFileId(nextFile.id);
        onNotify(
          `已完成「${serialized.fileName}」保存${annotationSuffix}，已自动切换至下一个待审文件「${nextFile.fileName}」`,
          'success'
        );
      } else {
        setNextFilePrompt({
          completedFileName: activeFile.fileName,
          savedFileName: serialized.fileName,
          annotationFileName: annotationFileName || undefined,
          keptCount: keptItems.length,
          modifiedCount: stats.modified,
          deletedCount: stats.deleted,
          annotatedCount: stats.annotated,
          nextFileId: nextFile.id,
          nextFileName: nextFile.fileName,
          rememberAutoNext: false,
        });
      }
    } else {
      onNotify(
        `已确认保存「${serialized.fileName}」${annotationSuffix}，队列中全部 ${updatedList.length} 个文件均已审核完成`,
        'success'
      );
    }
  };

  const executeCancelReview = () => {
    if (!activeFile) return;
    setCancelConfirmOpen(false);
    setShowVersions(false);
    setEditingRowId(null);
    setAnnotatingRowId(null);
    setSelectedRowIds(new Set());

    setFiles((prev) =>
      prev.map((file) => {
        if (file.id !== activeFile.id) return file;
        return {
          ...file,
          rows: buildInitialReviewRows(file.originalItems),
          versions: [],
          status: 'pending',
          savedFileName: undefined,
          confirmedAt: undefined,
          confirmedContent: undefined,
          confirmedMimeType: undefined,
        };
      })
    );
    onNotify(
      `已取消「${activeFile.fileName}」的审核：版本记录已全部删除，源文件未作任何修改`,
      'info'
    );
  };

  const handleRequestCancel = () => {
    if (!activeFile) return;
    const stats = computeReviewRowStats(activeFile.rows);
    const hasActivity =
      activeFile.versions.length > 0 ||
      stats.modified > 0 ||
      stats.deleted > 0 ||
      stats.annotated > 0 ||
      activeFile.status === 'confirmed';
    if (hasActivity) {
      setCancelConfirmOpen(true);
    } else {
      executeCancelReview();
    }
  };

  const handleExportAllConfirmedZip = async () => {
    const confirmedFiles = files.filter(
      (f) => f.status === 'confirmed' && f.confirmedContent
    );
    if (confirmedFiles.length === 0) {
      onNotify('当前没有已确认保存的审核文件可打包', 'info');
      return;
    }
    const zip = new JSZip();
    const patchDocs: ReviewPatchDocument[] = [];

    for (const f of confirmedFiles) {
      zip.file(f.savedFileName || f.fileName, f.confirmedContent!);
      const patchDoc = extractReviewPatchDocument(f);
      if (patchDoc) {
        patchDocs.push(patchDoc);
        const xlsxBytes = serializeReviewPatchToXlsx(patchDoc);
        zip.file(
          buildAnnotationFileName(f.savedFileName || f.fileName),
          xlsxBytes
        );
      }
    }

    const dateStamp = new Date().toISOString().slice(0, 10);
    if (patchDocs.length >= 2) {
      const summaryBytes = serializeMultiReviewPatchesToSummaryXlsx(patchDocs);
      zip.file(`00_审核批注变更汇总表_${dateStamp}.xlsx`, summaryBytes);
    }

    const blob = await zip.generateAsync({ type: 'blob' });
    const zipName = `已审核弹幕_${dateStamp}.zip`;
    triggerBrowserDownload(blob, zipName, 'application/zip');
    onNotify(
      patchDocs.length > 0
        ? `已打包导出 ${confirmedFiles.length} 个已审核弹幕文件及 ${patchDocs.length} 份审核批注变更表（${zipName}）`
        : `已打包导出 ${confirmedFiles.length} 个已审核弹幕文件（${zipName}）`,
      'success'
    );
  };

  const handleRemoveFile = (id: string) => {
    const remaining = files.filter((f) => f.id !== id);
    setFiles(remaining);
    if (activeFileId === id) {
      setActiveFileId(remaining[0]?.id || null);
    }
  };

  const handleClearAllFiles = async () => {
    setFiles([]);
    setActiveFileId(null);
    setShowVersions(false);
    await clearPersistedReviewState();
    onNotify('已清空全部审核文件及本地版本缓存', 'info');
  };

  const allPageSelected =
    pageRows.length > 0 && pageRows.every((r) => selectedRowIds.has(r.id));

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
        void handleImportFiles(e.dataTransfer.files);
      }}
      className="flex flex-col h-full min-h-0 relative"
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,.xml,.txt"
        multiple
        onChange={(e) => {
          void handleImportFiles(e.target.files);
          e.target.value = '';
        }}
        className="hidden"
      />

      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800">
        {/* Left File Queue Rail */}
        <aside className="lg:col-span-3 xl:col-span-3 flex flex-col min-h-0 bg-slate-50/60 dark:bg-[#0D131F]">
          <div className="p-4 border-b border-slate-200 dark:border-slate-800 space-y-3 shrink-0">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                审核队列
              </h2>
              {files.length > 0 && (
                <button
                  type="button"
                  onClick={() => void handleClearAllFiles()}
                  className="text-xs text-slate-500 hover:text-red-600 dark:hover:text-red-400 cursor-pointer whitespace-nowrap shrink-0"
                >
                  清空队列
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className={`w-full h-10 px-4 text-xs font-medium text-white rounded-lg inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                isDragOver
                  ? 'bg-blue-700 ring-2 ring-blue-400/50'
                  : 'bg-blue-600 hover:bg-blue-700'
              }`}
            >
              <FileUp className="w-4 h-4 shrink-0" />
              导入弹幕文件（支持多选 / 拖入）
            </button>

            {files.length > 0 && (
              <div className="space-y-2.5 pt-0.5">
                {/* Clean Progress Strip */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                    <span>
                      已审{' '}
                      <strong className="text-emerald-600 dark:text-emerald-400 font-mono">
                        {queueSummary.confirmed}
                      </strong>{' '}
                      / {queueSummary.total}
                    </span>
                    <span className="font-mono">
                      待审 {queueSummary.pending + queueSummary.inProgress} ·{' '}
                      {queueSummary.progressPct}%
                    </span>
                  </div>
                  <div className="h-1.5 w-full bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-emerald-600 dark:bg-emerald-500 transition-all duration-200"
                      style={{ width: `${queueSummary.progressPct}%` }}
                    />
                  </div>
                </div>

                {/* Queue Filter Segmented Control */}
                <div className="grid grid-cols-3 gap-1 p-0.5 bg-slate-200/70 dark:bg-slate-800/80 rounded-lg text-xs">
                  {(
                    [
                      { id: 'all', label: `全部 ${queueSummary.total}` },
                      {
                        id: 'pending',
                        label: `待审 ${queueSummary.pending + queueSummary.inProgress}`,
                      },
                      { id: 'confirmed', label: `已审 ${queueSummary.confirmed}` },
                    ] as Array<{ id: QueueFilter; label: string }>
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setQueueFilter(item.id)}
                      className={`py-1.5 px-2 rounded-md transition-colors whitespace-nowrap tabular-nums cursor-pointer ${
                        queueFilter === item.id
                          ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white font-medium shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>

                {files.length >= 6 && (
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={queueSearch}
                      onChange={(e) => setQueueSearch(e.target.value)}
                      placeholder="筛选文件名或媒资 code…"
                      className="w-full h-8 pl-8 pr-3 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/25 focus:border-blue-600"
                    />
                  </div>
                )}
              </div>
            )}
          </div>

          {/* File List */}
          <div className="flex-1 overflow-y-auto divide-y divide-slate-200/70 dark:divide-slate-800/70">
            {files.length === 0 ? (
              <div className="p-6 text-center space-y-2 text-xs text-slate-500 dark:text-slate-400">
                <ClipboardCheck className="w-7 h-7 text-slate-300 dark:text-slate-700 mx-auto" />
                <p className="font-medium text-slate-700 dark:text-slate-300">
                  队列为空
                </p>
                <p className="leading-relaxed">
                  支持多选或拖入 IPTV JSON、弹弹play JSON、B站 XML 等弹幕文件，自动识别已审核文件并提示剔除。
                </p>
              </div>
            ) : filteredQueueFiles.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-400">
                当前筛选下没有匹配的文件
              </div>
            ) : (
              filteredQueueFiles.map((file) => {
                const isSelected = file.id === activeFileId;
                const st = computeReviewRowStats(file.rows);
                return (
                  <div
                    key={file.id}
                    onClick={() => setActiveFileId(file.id)}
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
                          title={file.savedFileName || file.fileName}
                        >
                          {file.savedFileName || file.fileName}
                        </div>
                        <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                          <span>{file.formatLabel}</span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono">
                            {st.total.toLocaleString()} 条
                          </span>
                          {file.iptvMeta?.code && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono text-slate-600 dark:text-slate-300 truncate max-w-[110px]">
                                {file.iptvMeta.code}
                              </span>
                            </>
                          )}
                        </div>
                        <div className="mt-1 text-xs tabular-nums flex items-center gap-2">
                          {file.status === 'confirmed' ? (
                            <span className="text-emerald-600 dark:text-emerald-400 font-medium inline-flex items-center gap-1">
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                              已审核保存
                            </span>
                          ) : file.status === 'in_progress' ? (
                            <span className="text-amber-600 dark:text-amber-400 font-medium font-mono">
                              审核中 · v
                              {file.versions[file.versions.length - 1]
                                ?.versionNumber || 1}
                            </span>
                          ) : (
                            <span className="text-slate-400">待审核</span>
                          )}
                          {(st.modified > 0 ||
                            st.deleted > 0 ||
                            st.annotated > 0) && (
                            <span className="text-slate-500 dark:text-slate-400 font-mono">
                              改{st.modified}/删{st.deleted}/注{st.annotated}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-0.5 shrink-0">
                        {file.status === 'confirmed' && file.confirmedContent && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              triggerBrowserDownload(
                                file.confirmedContent!,
                                file.savedFileName || file.fileName,
                                file.confirmedMimeType ||
                                  'application/json;charset=utf-8'
                              );
                              const attachedName = downloadAnnotationForTask(
                                file,
                                { delayMs: 260 }
                              );
                              if (attachedName) {
                                onNotify(
                                  `已重新下载「${file.savedFileName || file.fileName}」及批注变更表「${attachedName}」`,
                                  'success'
                                );
                              }
                            }}
                            title={
                              st.modified > 0 ||
                              st.deleted > 0 ||
                              st.annotated > 0
                                ? '重新下载已审核文件（附带批注变更表）'
                                : '重新下载已审核文件'
                            }
                            className="p-1.5 text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 rounded cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {(st.modified > 0 ||
                          st.deleted > 0 ||
                          st.annotated > 0) && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              const name = downloadAnnotationForTask(file);
                              if (name) {
                                onNotify(`已导出批注变更表「${name}」`, 'success');
                              }
                            }}
                            title="单独下载审核批注变更表 (.xlsx)"
                            className="p-1.5 text-slate-400 hover:text-amber-600 dark:hover:text-amber-400 rounded cursor-pointer"
                          >
                            <FileSpreadsheet className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleRemoveFile(file.id);
                          }}
                          title="从队列移除"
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
          {queueSummary.confirmed > 0 && (
            <div className="p-3.5 border-t border-slate-200 dark:border-slate-800 shrink-0">
              <button
                type="button"
                onClick={() => void handleExportAllConfirmedZip()}
                className="w-full h-9 px-3 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-100 dark:hover:bg-emerald-950/70 rounded-lg inline-flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <FolderArchive className="w-4 h-4 shrink-0" />
                打包下载全部已审核 ZIP ({queueSummary.confirmed})
              </button>
            </div>
          )}
        </aside>

        {/* Right Primary Review Workbench */}
        <section className="lg:col-span-9 xl:col-span-9 flex flex-col min-h-0 bg-white dark:bg-[#111827]">
          {!activeFile || !activeStats ? (
            <div className="flex-1 flex items-center justify-center p-8">
              <div
                className={`max-w-xl w-full p-10 border border-dashed rounded-xl text-center space-y-5 transition-colors ${
                  isDragOver
                    ? 'border-blue-500 bg-blue-50/40 dark:bg-blue-950/20'
                    : 'border-slate-300 dark:border-slate-700 bg-slate-50/40 dark:bg-slate-900/20'
                }`}
              >
                <ClipboardCheck className="w-9 h-9 text-blue-600 dark:text-blue-400 mx-auto" />
                <div className="space-y-2">
                  <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                    导入弹幕文件，开始高效审核
                  </h1>
                  <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed max-w-md mx-auto">
                    支持批量拖入 IPTV JSON、弹弹play JSON、DPlayer JSON 与 B站 XML。全程支持键盘快速审阅、实时预览、自动版本快照与批注变更表导出。
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-xs text-slate-500 dark:text-slate-400 pt-1">
                  <span>
                    <kbd className="px-1.5 py-0.5 font-mono text-[11px] bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded">
                      ↑ / ↓
                    </kbd>{' '}
                    切换行
                  </span>
                  <span>
                    <kbd className="px-1.5 py-0.5 font-mono text-[11px] bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded">
                      E
                    </kbd>{' '}
                    修改文案
                  </span>
                  <span>
                    <kbd className="px-1.5 py-0.5 font-mono text-[11px] bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded">
                      D
                    </kbd>{' '}
                    快速删除
                  </span>
                  <span>
                    <kbd className="px-1.5 py-0.5 font-mono text-[11px] bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded">
                      N
                    </kbd>{' '}
                    添加批注
                  </span>
                  <span>
                    <kbd className="px-1.5 py-0.5 font-mono text-[11px] bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded">
                      P
                    </kbd>{' '}
                    时间点预览
                  </span>
                </div>

                <div>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="h-10 px-5 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-2 whitespace-nowrap cursor-pointer"
                  >
                    <FileUp className="w-4 h-4" />
                    选择本地弹幕文件
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <>
              {/* Sticky File Header & Primary Action Bar */}
              <div className="px-6 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0D131F] shrink-0 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <h1
                        className="text-base font-semibold text-slate-900 dark:text-slate-100 truncate"
                        title={activeFile.savedFileName || activeFile.fileName}
                      >
                        {activeFile.savedFileName || activeFile.fileName}
                      </h1>
                      {activeFile.status === 'confirmed' && (
                        <span className="text-xs font-medium text-emerald-600 dark:text-emerald-400 whitespace-nowrap shrink-0">
                          · 已审核
                        </span>
                      )}
                    </div>
                    <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span>{activeFile.formatLabel}</span>
                      {activeFile.iptvMeta?.code && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono text-slate-700 dark:text-slate-300">
                            code {activeFile.iptvMeta.code}
                          </span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span>
                        共{' '}
                        <strong className="text-slate-900 dark:text-slate-100 font-mono">
                          {activeStats.total.toLocaleString()}
                        </strong>{' '}
                        条
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>
                        保留{' '}
                        <strong className="text-emerald-600 dark:text-emerald-400 font-mono">
                          {activeStats.kept.toLocaleString()}
                        </strong>
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>
                        修改{' '}
                        <strong className="text-blue-600 dark:text-blue-400 font-mono">
                          {activeStats.modified}
                        </strong>
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>
                        删除{' '}
                        <strong className="text-red-600 dark:text-red-400 font-mono">
                          {activeStats.deleted}
                        </strong>
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>
                        批注{' '}
                        <strong className="text-amber-600 dark:text-amber-400 font-mono">
                          {activeStats.annotated}
                        </strong>
                      </span>
                    </div>
                  </div>

                  {/* Action Controls */}
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => handlePreviewActiveFile()}
                      title="在弹幕预览页模拟查看当前审核后的滚动效果"
                      className="h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Eye className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                      预览效果
                    </button>

                    <button
                      type="button"
                      disabled={activeFile.versions.length === 0}
                      onClick={handleUndoLastStep}
                      title="撤销上一步操作 (Ctrl/Cmd + Z)"
                      className="h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Undo2 className="w-3.5 h-3.5" />
                      撤销
                    </button>

                    {(activeStats.modified > 0 ||
                      activeStats.deleted > 0 ||
                      activeStats.annotated > 0) && (
                      <button
                        type="button"
                        onClick={() => {
                          const name = downloadAnnotationForTask(activeFile);
                          if (name) {
                            onNotify(`已导出审核批注变更表「${name}」`, 'success');
                          }
                        }}
                        title="单独导出当前文件的审核批注变更表 (.xlsx)"
                        className="h-9 px-3 text-xs font-medium text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 hover:bg-amber-100 dark:hover:bg-amber-950/70 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <FileSpreadsheet className="w-3.5 h-3.5" />
                        导出批注表
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setShowVersions((v) => !v)}
                      className={`h-9 px-3 text-xs font-medium rounded-lg border inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                        showVersions
                          ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 border-slate-900 dark:border-slate-100'
                          : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                      }`}
                    >
                      <History className="w-3.5 h-3.5" />
                      版本
                      <span className="font-mono tabular-nums">
                        ({activeFile.versions.length})
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={handleRequestCancel}
                      className="h-9 px-3 text-xs font-medium text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                      取消
                    </button>

                    <button
                      type="button"
                      onClick={handleConfirmReview}
                      className="h-9 px-4 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                    >
                      <Check className="w-4 h-4" />
                      确认审核并保存
                    </button>
                  </div>
                </div>

                {/* Filter, Search, Bulk Actions & Shortcuts Toolbar */}
                <div className="pt-2.5 border-t border-slate-200/80 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2.5 min-w-0">
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        ref={searchInputRef}
                        type="text"
                        value={searchQuery}
                        onChange={(e) => {
                          setSearchQuery(e.target.value);
                          setPage(1);
                        }}
                        placeholder="搜索弹幕、批注或时间 (按 / 聚焦)…"
                        className="h-8 pl-8 pr-7 w-60 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/25 focus:border-blue-600"
                      />
                      {searchQuery && (
                        <button
                          type="button"
                          onClick={() => {
                            setSearchQuery('');
                            setPage(1);
                          }}
                          aria-label="清空搜索"
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>

                    {/* Segmented Status Filter */}
                    <div className="inline-flex items-center p-0.5 bg-slate-200/70 dark:bg-slate-800 rounded-lg text-xs">
                      {(
                        [
                          { id: 'all', label: `全部 ${activeStats.total}` },
                          { id: 'modified', label: `已修改 ${activeStats.modified}` },
                          { id: 'deleted', label: `已删除 ${activeStats.deleted}` },
                          { id: 'annotated', label: `有批注 ${activeStats.annotated}` },
                          {
                            id: 'unchanged',
                            label: `未改动 ${activeStats.total - activeStats.modified - activeStats.deleted}`,
                          },
                        ] as Array<{ id: RowFilter; label: string }>
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => {
                            setRowFilter(tab.id);
                            setPage(1);
                          }}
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

                  <div className="flex items-center gap-3 shrink-0">
                    <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer select-none whitespace-nowrap">
                      <input
                        type="checkbox"
                        checked={autoAdvanceNext}
                        onChange={(e) => updateAutoAdvance(e.target.checked)}
                        className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                      />
                      <span>确认后自动切换下一个</span>
                    </label>

                    <button
                      type="button"
                      onClick={() => setShowShortcuts(true)}
                      className="h-8 px-2.5 text-xs text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/60 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
                    >
                      <Keyboard className="w-3.5 h-3.5" />
                      快捷键
                    </button>
                  </div>
                </div>

                {/* Contextual Bulk Selection Action Bar */}
                {selectedRowIds.size > 0 && (
                  <div className="pt-2.5 border-t border-slate-200/80 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-slate-800 dark:text-slate-200 tabular-nums">
                        已勾选 {selectedRowIds.size} 条弹幕
                      </span>
                      <button
                        type="button"
                        onClick={() => handleBulkDelete(true)}
                        className="h-7 px-2.5 text-xs font-medium text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 hover:bg-red-100 dark:hover:bg-red-950/70 rounded-md cursor-pointer"
                      >
                        批量删除
                      </button>
                      <button
                        type="button"
                        onClick={() => handleBulkDelete(false)}
                        className="h-7 px-2.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-100 dark:hover:bg-emerald-950/70 rounded-md cursor-pointer"
                      >
                        批量恢复
                      </button>
                      <span className="text-slate-300 dark:text-slate-700">|</span>
                      <span className="text-slate-500 dark:text-slate-400">
                        批量批注：
                      </span>
                      {QUICK_NOTE_PRESETS.slice(0, 4).map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => handleBulkQuickNote(preset)}
                          className="h-7 px-2 text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-900/60 hover:bg-amber-100 dark:hover:bg-amber-950/60 rounded-md cursor-pointer"
                        >
                          {preset}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      onClick={() => setSelectedRowIds(new Set())}
                      className="text-slate-500 hover:text-slate-900 dark:hover:text-slate-200 cursor-pointer"
                    >
                      取消选择
                    </button>
                  </div>
                )}
              </div>

              {/* Workspace Body: High-Legibility Review Table + Collapsible Version History */}
              <div className="flex-1 min-h-0 flex overflow-hidden">
                <div className="flex-1 min-w-0 flex flex-col min-h-0">
                  <div ref={tableScrollRef} className="flex-1 overflow-y-auto">
                    <table className="w-full text-left border-collapse">
                      <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
                        <tr>
                          <th className="w-11 px-4 py-2.5">
                            <input
                              type="checkbox"
                              checked={allPageSelected}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                setSelectedRowIds((prev) => {
                                  const next = new Set(prev);
                                  for (const r of pageRows) {
                                    if (checked) next.add(r.id);
                                    else next.delete(r.id);
                                  }
                                  return next;
                                });
                              }}
                              className="rounded border-slate-300 text-blue-600 focus:ring-blue-600 cursor-pointer"
                            />
                          </th>
                          <th className="w-16 py-2.5 font-mono font-medium">序号</th>
                          <th className="w-24 py-2.5 font-mono font-medium">
                            时间点
                          </th>
                          <th className="py-2.5 font-medium">
                            弹幕正文（点击选中行，双击或按 E 修改）
                          </th>
                          <th className="w-60 py-2.5 font-medium">审核批注</th>
                          <th className="w-44 px-4 py-2.5 text-right font-medium">
                            快捷操作
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                        {pageRows.length === 0 ? (
                          <tr>
                            <td
                              colSpan={6}
                              className="py-16 text-center text-sm text-slate-400"
                            >
                              当前筛选条件下没有匹配的弹幕条目
                            </td>
                          </tr>
                        ) : (
                          pageRows.map((row) => {
                            const isModified =
                              !row.deleted && row.text !== row.originalText;
                            const isEditing = editingRowId === row.id;
                            const isAnnotating = annotatingRowId === row.id;
                            const isFocused = focusedRowId === row.id;

                            return (
                              <tr
                                key={row.id}
                                ref={(el) => {
                                  if (el) rowRefsMap.current.set(row.id, el);
                                  else rowRefsMap.current.delete(row.id);
                                }}
                                onClick={() => setFocusedRowId(row.id)}
                                className={`transition-colors ${
                                  isFocused
                                    ? 'bg-blue-50/75 dark:bg-blue-950/35 ring-1 ring-inset ring-blue-500/35'
                                    : row.deleted
                                      ? 'bg-red-50/40 dark:bg-red-950/15 text-slate-400'
                                      : isModified
                                        ? 'bg-blue-50/30 dark:bg-blue-950/15'
                                        : 'hover:bg-slate-50/80 dark:hover:bg-slate-800/30'
                                }`}
                              >
                                <td className="px-4 py-3 align-top">
                                  <input
                                    type="checkbox"
                                    checked={selectedRowIds.has(row.id)}
                                    onClick={(e) => e.stopPropagation()}
                                    onChange={(e) => {
                                      const checked = e.target.checked;
                                      setSelectedRowIds((prev) => {
                                        const next = new Set(prev);
                                        if (checked) next.add(row.id);
                                        else next.delete(row.id);
                                        return next;
                                      });
                                    }}
                                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-600 mt-1 cursor-pointer"
                                  />
                                </td>

                                <td className="py-3 font-mono text-xs tabular-nums text-slate-400 align-top pt-3.5">
                                  {row.index}
                                </td>

                                <td className="py-3 align-top pt-3">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handlePreviewActiveFile(row.time);
                                    }}
                                    title="跳转至弹幕预览查看该时间点滚动效果 (P)"
                                    className="font-mono text-xs tabular-nums text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                                  >
                                    {formatSeconds(row.time)}
                                  </button>
                                </td>

                                <td className="py-3 pr-4 align-top">
                                  {isEditing ? (
                                    <div
                                      className="flex items-center gap-2"
                                      onClick={(e) => e.stopPropagation()}
                                    >
                                      <input
                                        type="text"
                                        autoFocus
                                        value={editingText}
                                        onChange={(e) =>
                                          setEditingText(e.target.value)
                                        }
                                        onKeyDown={(e) => {
                                          if (e.key === 'Enter')
                                            handleCommitRowEdit(row);
                                          if (e.key === 'Escape')
                                            setEditingRowId(null);
                                        }}
                                        className="flex-1 h-8 px-2.5 text-sm bg-white dark:bg-slate-900 border border-blue-500 rounded-md text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                                      />
                                      <button
                                        type="button"
                                        onClick={() => handleCommitRowEdit(row)}
                                        className="h-8 px-3 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md whitespace-nowrap cursor-pointer"
                                      >
                                        保存
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setEditingRowId(null)}
                                        className="h-8 px-2.5 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md whitespace-nowrap cursor-pointer"
                                      >
                                        取消
                                      </button>
                                    </div>
                                  ) : (
                                    <div
                                      onDoubleClick={() => {
                                        if (row.deleted) return;
                                        setEditingRowId(row.id);
                                        setEditingText(row.text);
                                      }}
                                      className="space-y-1"
                                    >
                                      <div
                                        className={`text-[14px] leading-relaxed break-words ${
                                          row.deleted
                                            ? 'line-through text-slate-400 dark:text-slate-500'
                                            : 'text-slate-900 dark:text-slate-100'
                                        }`}
                                      >
                                        {row.text}
                                        {isModified && (
                                          <span className="ml-2 text-xs font-medium text-blue-600 dark:text-blue-400">
                                            · 已修改
                                          </span>
                                        )}
                                        {row.deleted && (
                                          <span className="ml-2 text-xs font-medium text-red-600 dark:text-red-400">
                                            · 已删除
                                          </span>
                                        )}
                                      </div>
                                      {isModified && (
                                        <div className="text-xs text-slate-400 line-through break-words">
                                          原文：{row.originalText}
                                        </div>
                                      )}
                                    </div>
                                  )}
                                </td>

                                <td
                                  className="py-3 pr-3 align-top"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  {isAnnotating ? (
                                    <div className="space-y-2">
                                      <div className="flex items-center gap-1.5">
                                        <input
                                          type="text"
                                          autoFocus
                                          value={annotatingText}
                                          onChange={(e) =>
                                            setAnnotatingText(e.target.value)
                                          }
                                          onKeyDown={(e) => {
                                            if (e.key === 'Enter')
                                              handleCommitRowNote(row);
                                            if (e.key === 'Escape')
                                              setAnnotatingRowId(null);
                                          }}
                                          placeholder="输入审核批注…"
                                          className="flex-1 min-w-0 h-8 px-2.5 text-xs bg-white dark:bg-slate-900 border border-amber-500 rounded-md text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-amber-500/30"
                                        />
                                        <button
                                          type="button"
                                          onClick={() =>
                                            handleCommitRowNote(row)
                                          }
                                          className="h-8 px-2.5 text-xs font-medium text-white bg-amber-600 hover:bg-amber-700 rounded-md whitespace-nowrap cursor-pointer"
                                        >
                                          确定
                                        </button>
                                      </div>
                                      {/* One-click Reviewer Annotation Presets */}
                                      <div className="flex flex-wrap gap-1">
                                        {QUICK_NOTE_PRESETS.map((preset) => (
                                          <button
                                            key={preset}
                                            type="button"
                                            onClick={() =>
                                              handleCommitRowNote(row, preset)
                                            }
                                            className="px-2 py-0.5 text-[11px] text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 hover:bg-amber-100 dark:hover:bg-amber-950/80 rounded cursor-pointer"
                                          >
                                            {preset}
                                          </button>
                                        ))}
                                      </div>
                                    </div>
                                  ) : row.note ? (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setFocusedRowId(row.id);
                                        setAnnotatingRowId(row.id);
                                        setAnnotatingText(row.note);
                                      }}
                                      className="text-left text-xs text-amber-700 dark:text-amber-300 hover:underline break-words cursor-pointer leading-relaxed"
                                    >
                                      {row.note}
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setFocusedRowId(row.id);
                                        setAnnotatingRowId(row.id);
                                        setAnnotatingText('');
                                      }}
                                      className="text-xs text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer pt-0.5"
                                    >
                                      + 添加批注
                                    </button>
                                  )}
                                </td>

                                <td
                                  className="px-4 py-2.5 text-right align-top whitespace-nowrap"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <div className="inline-flex items-center gap-1">
                                    {!row.deleted && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setFocusedRowId(row.id);
                                          setEditingRowId(row.id);
                                          setEditingText(row.text);
                                        }}
                                        title="修改弹幕 (E)"
                                        className="h-7 px-2 text-xs text-slate-600 dark:text-slate-300 hover:text-blue-600 dark:hover:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/40 rounded-md inline-flex items-center gap-1 cursor-pointer"
                                      >
                                        <Edit3 className="w-3.5 h-3.5" />
                                        修改
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setFocusedRowId(row.id);
                                        setAnnotatingRowId(row.id);
                                        setAnnotatingText(row.note);
                                      }}
                                      title="编辑批注 (N)"
                                      className="h-7 px-1.5 text-xs text-slate-500 hover:text-amber-600 dark:hover:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950/40 rounded-md inline-flex items-center cursor-pointer"
                                    >
                                      <MessageSquarePlus className="w-3.5 h-3.5" />
                                    </button>
                                    {(isModified || row.deleted) && (
                                      <button
                                        type="button"
                                        onClick={() => handleRevertRow(row)}
                                        title="还原为原始弹幕 (R)"
                                        className="h-7 px-1.5 text-xs text-slate-500 hover:text-emerald-600 dark:hover:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 rounded-md inline-flex items-center cursor-pointer"
                                      >
                                        <RotateCcw className="w-3.5 h-3.5" />
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => handleToggleDeleteRow(row)}
                                      title={
                                        row.deleted
                                          ? '恢复该条弹幕 (D)'
                                          : '删除该条弹幕 (D)'
                                      }
                                      className={`h-7 px-2 text-xs rounded-md inline-flex items-center gap-1 cursor-pointer ${
                                        row.deleted
                                          ? 'text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 font-medium'
                                          : 'text-slate-500 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40'
                                      }`}
                                    >
                                      {row.deleted ? (
                                        <>
                                          <Undo2 className="w-3.5 h-3.5" />
                                          恢复
                                        </>
                                      ) : (
                                        <>
                                          <Trash2 className="w-3.5 h-3.5" />
                                          删除
                                        </>
                                      )}
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>

                  {/* Pagination Footer */}
                  <div className="px-6 py-2.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0D131F] flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400 shrink-0 tabular-nums">
                    <div className="flex items-center gap-3">
                      <span>
                        第{' '}
                        {filteredRows.length === 0
                          ? 0
                          : (safePage - 1) * pageSize + 1}{' '}
                        - {Math.min(safePage * pageSize, filteredRows.length)} 条，共{' '}
                        {filteredRows.length.toLocaleString()} 条
                      </span>
                      <label className="inline-flex items-center gap-1.5 whitespace-nowrap">
                        <span>每页</span>
                        <select
                          value={pageSize}
                          onChange={(e) =>
                            handlePageSizeChange(Number(e.target.value))
                          }
                          aria-label="每页显示条数"
                          className="h-7 px-2 text-xs font-mono tabular-nums bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-700 dark:text-slate-200 cursor-pointer focus:outline-none focus:ring-2 focus:ring-blue-600/25 focus:border-blue-600"
                        >
                          {PAGE_SIZE_OPTIONS.map((opt) => (
                            <option key={opt} value={opt}>
                              {opt} 条
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={safePage <= 1}
                        onClick={() => goToPage(safePage - 1)}
                        className="h-8 px-2.5 border border-slate-200 dark:border-slate-700 rounded-md bg-white dark:bg-slate-900 disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
                      >
                        <ChevronLeft className="w-3.5 h-3.5" />
                        上一页
                      </button>
                      <span className="font-mono px-1">
                        {safePage} / {totalPages}
                      </span>
                      <button
                        type="button"
                        disabled={safePage >= totalPages}
                        onClick={() => goToPage(safePage + 1)}
                        className="h-8 px-2.5 border border-slate-200 dark:border-slate-700 rounded-md bg-white dark:bg-slate-900 disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
                      >
                        下一页
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>

                {/* Collapsible Auto-Saved Version History Side Panel */}
                {showVersions && (
                  <aside className="w-76 shrink-0 border-l border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0D131F] flex flex-col min-h-0">
                    <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between shrink-0">
                      <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        自动保存版本记录
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowVersions(false)}
                        className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    <div className="flex-1 overflow-y-auto divide-y divide-slate-200/70 dark:divide-slate-800/70">
                      {activeFile.versions.length === 0 ? (
                        <div className="p-5 text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                          暂无版本快照。每次修改、删除、恢复或批注后都会自动记录一个可回滚的版本。
                        </div>
                      ) : (
                        [...activeFile.versions].reverse().map((ver, idx) => (
                          <div
                            key={ver.id}
                            className="p-3.5 space-y-1.5 text-xs"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                                v{ver.versionNumber}
                                {idx === 0 && (
                                  <span className="ml-1.5 font-sans font-normal text-blue-600 dark:text-blue-400">
                                    当前
                                  </span>
                                )}
                              </span>
                              <span className="font-mono tabular-nums text-[11px] text-slate-400">
                                {formatTimeShort(ver.timestamp)}
                              </span>
                            </div>
                            <p className="text-slate-700 dark:text-slate-300 leading-snug break-words">
                              {ver.actionSummary}
                            </p>
                            <div className="flex items-center justify-between pt-0.5">
                              <span className="text-[11px] font-mono tabular-nums text-slate-400">
                                改{ver.modifiedCount} · 删{ver.deletedCount} · 注
                                {ver.annotatedCount}
                              </span>
                              {idx > 0 && (
                                <button
                                  type="button"
                                  onClick={() => handleRestoreVersion(ver)}
                                  className="text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                                >
                                  回滚到此版本
                                </button>
                              )}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </aside>
                )}
              </div>
            </>
          )}
        </section>
      </div>

      {/* Modal: Keyboard Shortcuts Reference */}
      {showShortcuts && (
        <div
          onClick={() => setShowShortcuts(false)}
          className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-[1px] flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl shadow-xl overflow-hidden"
          >
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                审核员快捷键指南
              </h3>
              <button
                type="button"
                onClick={() => setShowShortcuts(false)}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 divide-y divide-slate-100 dark:divide-slate-800 text-xs">
              {[
                ['↑ / ↓ 或 J / K', '上下移动当前审核行（支持跨页）'],
                ['E 或 Enter', '编辑当前选中弹幕'],
                ['D 或 Backspace', '删除 / 恢复当前弹幕（删除后自动跳下一条）'],
                ['N', '为当前弹幕添加或修改审核批注'],
                ['R', '还原当前弹幕为原始内容'],
                ['P', '在弹幕预览页查看该时间点滚动效果'],
                ['Space', '勾选 / 取消勾选当前行（用于批量操作）'],
                ['/', '快速聚焦搜索框'],
                ['← / →', '切换上一页 / 下一页'],
                ['Ctrl / Cmd + Z', '撤销上一步审核改动'],
                ['Alt + 1 / 2 / 3', '在弹幕审核 / 预览 / 批注修订间切换'],
              ].map(([keys, desc]) => (
                <div
                  key={keys}
                  className="py-2 flex items-center justify-between gap-4"
                >
                  <span className="text-slate-600 dark:text-slate-300">
                    {desc}
                  </span>
                  <kbd className="px-2 py-0.5 font-mono text-[11px] bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded text-slate-800 dark:text-slate-200 shrink-0">
                    {keys}
                  </kbd>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Modal 1: Already-Reviewed Files Detected on Batch Import */}
      {reviewedImportPrompt && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="w-full max-w-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl shadow-xl overflow-hidden flex flex-col max-h-[80vh]">
            <div className="p-5 space-y-3 overflow-y-auto">
              <div className="flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    检测到 {reviewedImportPrompt.reviewed.length} 个已审核文件，是否自动剔除？
                  </h3>
                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                    系统已自动识别出以下文件已标注「已审核」（来自 JSON/XML 抬头或文件名），建议剔除以避免重复审核：
                  </p>
                </div>
              </div>

              <div className="border border-slate-200 dark:border-slate-800 rounded-lg divide-y divide-slate-100 dark:divide-slate-800/70 max-h-52 overflow-y-auto text-xs">
                {reviewedImportPrompt.reviewed.map((item, idx) => (
                  <div
                    key={`${item.fileName}-${idx}`}
                    className="px-3 py-2 flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-slate-900 dark:text-slate-100 truncate">
                        {item.fileName}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        {item.info.reviewDetectedBy || '已审核标记'}
                        {item.info.reviewedAt
                          ? ` · ${item.info.reviewedAt}`
                          : ''}
                      </div>
                    </div>
                    <span className="text-[11px] font-mono text-emerald-600 dark:text-emerald-400 shrink-0">
                      已审核
                    </span>
                  </div>
                ))}
              </div>

              <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                本次同时包含{' '}
                <strong>{reviewedImportPrompt.unreviewed.length}</strong>{' '}
                个未审核文件
                {reviewedImportPrompt.invalidCount > 0
                  ? `（另有 ${reviewedImportPrompt.invalidCount} 个无效文件已忽略）`
                  : ''}
                。
              </p>
            </div>

            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0D131F] flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  const { reviewed, unreviewed, invalidCount } =
                    reviewedImportPrompt;
                  setReviewedImportPrompt(null);
                  commitImportedCandidates(
                    [...unreviewed, ...reviewed],
                    0,
                    invalidCount
                  );
                }}
                className="h-9 px-3.5 text-xs text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
              >
                全部导入（含已审核）
              </button>
              <button
                type="button"
                onClick={() => {
                  const { reviewed, unreviewed, invalidCount } =
                    reviewedImportPrompt;
                  setReviewedImportPrompt(null);
                  commitImportedCandidates(
                    unreviewed,
                    reviewed.length,
                    invalidCount
                  );
                }}
                className="h-9 px-4 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
              >
                {reviewedImportPrompt.unreviewed.length > 0
                  ? `剔除已审核，仅导入 ${reviewedImportPrompt.unreviewed.length} 个待审文件`
                  : '剔除全部已审核文件'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal 2: Cancel Review Confirmation */}
      {cancelConfirmOpen && activeFile && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl shadow-xl overflow-hidden">
            <div className="p-5 space-y-2.5">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                确定取消当前文件的审核？
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                点击确认取消后，系统将
                <strong>
                  删除「{activeFile.fileName}」的全部 {activeFile.versions.length}{' '}
                  条版本记录
                </strong>
                ，放弃本次全部修改、删除与批注，且
                <strong>不对源文件做任何修改</strong>。
              </p>
            </div>
            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0D131F] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setCancelConfirmOpen(false)}
                className="h-9 px-3.5 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
              >
                继续审核
              </button>
              <button
                type="button"
                onClick={executeCancelReview}
                className="h-9 px-4 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg cursor-pointer"
              >
                确认取消并删除版本记录
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal 3: Post-Confirm Next-File Prompt */}
      {nextFilePrompt && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl shadow-xl overflow-hidden">
            <div className="p-5 space-y-3">
              <div className="flex items-start gap-3">
                <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    审核已确认并按原格式保存，是否审核下一个文件？
                  </h3>
                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed tabular-nums">
                    已保存：
                    <span className="font-mono">
                      {nextFilePrompt.savedFileName}
                    </span>
                    （保留 {nextFilePrompt.keptCount} 条，修改{' '}
                    {nextFilePrompt.modifiedCount} 条，删除{' '}
                    {nextFilePrompt.deletedCount} 条，批注{' '}
                    {nextFilePrompt.annotatedCount} 条，已标注「已审核」）。
                  </p>
                  {nextFilePrompt.annotationFileName && (
                    <p className="text-xs text-amber-700 dark:text-amber-300 leading-relaxed">
                      已自动附带下载批注变更表：
                      <span className="font-mono">
                        {nextFilePrompt.annotationFileName}
                      </span>
                    </p>
                  )}
                </div>
              </div>

              <div className="px-3 py-2.5 rounded-lg bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 text-xs">
                <span className="text-slate-500 dark:text-slate-400">
                  下一个待审文件：
                </span>
                <span className="font-medium text-slate-900 dark:text-slate-100 break-all">
                  {nextFilePrompt.nextFileName}
                </span>
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer pt-0.5">
                <input
                  type="checkbox"
                  checked={nextFilePrompt.rememberAutoNext}
                  onChange={(e) =>
                    setNextFilePrompt((prev) =>
                      prev
                        ? { ...prev, rememberAutoNext: e.target.checked }
                        : null
                    )
                  }
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                <span>下一次确认后自动进行下一个文件的审核</span>
              </label>
            </div>

            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0D131F] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  if (nextFilePrompt.rememberAutoNext) {
                    updateAutoAdvance(true);
                  }
                  setNextFilePrompt(null);
                }}
                className="h-9 px-3.5 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
              >
                留在当前文件
              </button>
              <button
                type="button"
                onClick={() => {
                  if (nextFilePrompt.rememberAutoNext) {
                    updateAutoAdvance(true);
                  }
                  const targetId = nextFilePrompt.nextFileId;
                  setNextFilePrompt(null);
                  setActiveFileId(targetId);
                }}
                className="h-9 px-4 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
              >
                进入下一个文件审核
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Download,
  Eye,
  FileUp,
  Film,
  Maximize2,
  Minimize2,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  Search,
  Trash2,
  Undo2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  DanmuInspectionPayload,
  ParsedDanmuItem,
  PreviewSyncAction,
} from '../types/danmu';
import {
  convertToAss,
  formatSeconds,
  getDanmuModeLabel,
  IPTV_DANMU_RAW_FORMAT,
  parseDanmuText,
  sanitizeFileName,
  serializeToArtplayerJson,
  serializeToBiliXml,
  serializeToDdplayJson,
  serializeToDplayerJson,
  serializeToIptvRawV1,
  triggerBrowserDownload,
} from '../lib/danmuFormats';

interface InspectorViewProps {
  payload: DanmuInspectionPayload | null;
  settings: AppSettings;
  isActiveTab: boolean;
  onLoadLocalPayload: (payload: DanmuInspectionPayload) => void;
  onSendToReview?: (payload: DanmuInspectionPayload) => void;
  onReturnOrigin?: (origin: 'review' | 'patch') => void;
  onSyncReviewEdit?: (action: PreviewSyncAction) => void;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

type ExportTarget =
  | 'iptv-raw-v1'
  | 'xml'
  | 'json'
  | 'ass'
  | 'dplayer.json'
  | 'artplayer.json';

interface PreviewEntry {
  key: string;
  item: ParsedDanmuItem;
  originalText: string;
  deleted: boolean;
}

interface PreviewUndoRecord {
  key: string;
  rowId: string;
  prevText: string;
  prevDeleted: boolean;
}

interface ScheduledDanmu {
  item: ParsedDanmuItem;
  key: string;
  renderMode: 'scroll' | 'top' | 'bottom';
  lane: number;
  startTime: number;
  endTime: number;
  duration: number;
  width: number;
  speed: number;
  renderColor: string;
}

const IPTV_TRACK_COUNT = 3;
const FULL_TRACK_COUNT = 8;
const TV_VIRTUAL_W = 1920;
const TV_TRACK_GAP_PX = 56;
const TV_TOP_MARGIN_PX = 28;
const TABLE_PAGE_SIZE = 200;

let cachedMeasureCtx: CanvasRenderingContext2D | null = null;
function measureDanmuWidth(text: string, fontPx: number): number {
  if (typeof document !== 'undefined') {
    if (!cachedMeasureCtx) {
      const canvas = document.createElement('canvas');
      cachedMeasureCtx = canvas.getContext('2d');
    }
    if (cachedMeasureCtx) {
      cachedMeasureCtx.font = `500 ${fontPx}px "DM Sans", "PingFang SC", "Microsoft YaHei", sans-serif`;
      return Math.ceil(cachedMeasureCtx.measureText(text).width);
    }
  }
  let w = 0;
  for (const ch of text) {
    w += ch.charCodeAt(0) > 127 ? fontPx : fontPx * 0.58;
  }
  return Math.ceil(w);
}

function isVideoFile(file: File): boolean {
  return (
    file.type.startsWith('video/') ||
    /\.(mp4|webm|mkv|mov|m4v|ogv|ogg|avi)$/i.test(file.name)
  );
}

function pickInitialExportTarget(
  fmt: AppSettings['defaultFormat']
): ExportTarget {
  if (
    fmt === 'iptv-raw-v1' ||
    fmt === 'xml' ||
    fmt === 'json' ||
    fmt === 'ass' ||
    fmt === 'dplayer.json' ||
    fmt === 'artplayer.json'
  ) {
    return fmt;
  }
  return 'iptv-raw-v1';
}

export const InspectorView: React.FC<InspectorViewProps> = ({
  payload,
  settings,
  isActiveTab,
  onLoadLocalPayload,
  onSendToReview,
  onReturnOrigin,
  onSyncReviewEdit,
  onNotify,
}) => {
  const [filterQuery, setFilterQuery] = useState('');
  const [modeFilter, setModeFilter] = useState<
    'all' | 'scroll' | 'top' | 'bottom'
  >('all');
  const [hideDeleted, setHideDeleted] = useState(false);
  const [tablePage, setTablePage] = useState(1);
  const [exportTarget, setExportTarget] = useState<ExportTarget>(() =>
    pickInitialExportTarget(settings.defaultFormat)
  );
  const [exportFilteredOnly, setExportFilteredOnly] = useState(false);
  const [iptvRenderMode, setIptvRenderMode] = useState<boolean>(
    () => Boolean(payload?.iptvMeta) || payload?.rawFormat === 'iptv-raw-v1'
  );
  const [dropOnOverflow, setDropOnOverflow] = useState<boolean>(true);
  const [importError, setImportError] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);

  // Editable working copy of preview items (for inline double-click edit/delete)
  const [workingEntries, setWorkingEntries] = useState<PreviewEntry[]>(() =>
    (payload?.items || []).map((item, idx) => ({
      key: `${item.id}__${idx}`,
      item,
      originalText: item.text,
      deleted: false,
    }))
  );
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const [undoStack, setUndoStack] = useState<PreviewUndoRecord[]>([]);

  // Stage simulator & synchronized local video state
  const [currentTime, setCurrentTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<1 | 1.5 | 2 | 4>(1);
  const [stageWidth, setStageWidth] = useState(560);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoName, setVideoName] = useState('');
  const [videoDuration, setVideoDuration] = useState(0);
  const [videoMuted, setVideoMuted] = useState(false);
  const [videoVolume, setVideoVolume] = useState(0.8);
  const [danmuOffset, setDanmuOffset] = useState(0);

  const stageWrapperRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const videoUrlRef = useRef<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);

  // Revoke object URL on unmount to prevent memory leaks
  useEffect(() => {
    return () => {
      if (videoUrlRef.current) {
        URL.revokeObjectURL(videoUrlRef.current);
      }
    };
  }, []);

  const activeItems = useMemo(
    () => workingEntries.filter((e) => !e.deleted).map((e) => e.item),
    [workingEntries]
  );

  const { modifiedCount, deletedCount } = useMemo(() => {
    let modified = 0;
    let deleted = 0;
    for (const entry of workingEntries) {
      if (entry.deleted) deleted++;
      else if (entry.item.text !== entry.originalText) modified++;
    }
    return { modifiedCount: modified, deletedCount: deleted };
  }, [workingEntries]);

  const canSyncToReview = Boolean(
    payload?.originTab === 'review' && payload.originFileId && onSyncReviewEdit
  );

  // Track pixel width of 16:9 stage for proportional TV scaling
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const updateWidth = () => {
      const w = el.clientWidth;
      if (w > 0) setStageWidth(w);
    };
    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [workingEntries.length, videoUrl, isFullscreen, isActiveTab]);

  // Synchronize fullscreen with ESC / browser fullscreenchange
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isFullscreen) {
        if (document.fullscreenElement) {
          void document.exitFullscreen();
        } else {
          setIsFullscreen(false);
        }
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isFullscreen]);

  const handleToggleFullscreen = async () => {
    const wrapper = stageWrapperRef.current;
    if (isFullscreen) {
      if (document.fullscreenElement) {
        try {
          await document.exitFullscreen();
        } catch {
          setIsFullscreen(false);
        }
      } else {
        setIsFullscreen(false);
      }
      return;
    }
    if (wrapper && wrapper.requestFullscreen) {
      try {
        await wrapper.requestFullscreen();
        setIsFullscreen(true);
        return;
      } catch {
        // Fallback for sandboxed iframes
      }
    }
    setIsFullscreen(true);
  };

  const tvFontPx = Math.max(28, Math.min(48, settings.assConfig.fontSize || 38));
  const tvLaneHeightPx = Math.round(tvFontPx * 1.48);
  const visualScale = Math.max(0.2, stageWidth / TV_VIRTUAL_W);
  const renderFontPx = Math.max(10, Number((tvFontPx * visualScale).toFixed(1)));
  const renderLineHeightPx = Math.max(14, Math.round(renderFontPx * 1.42));

  const maxDuration = useMemo(() => {
    const danmuLast =
      activeItems.length > 0
        ? activeItems.reduce((max, it) => (it.time > max ? it.time : max), 0)
        : 0;
    const danmuDur = danmuLast > 0 ? Math.ceil(danmuLast + 10) : 0;
    const metaDur =
      payload?.videoDuration && payload.videoDuration > 0
        ? payload.videoDuration
        : 0;
    const localVidDur = videoDuration > 0 ? videoDuration : 0;
    const best = Math.max(localVidDur, metaDur, danmuDur);
    return best > 0 ? best : 0;
  }, [payload, activeItems, videoDuration]);

  const firstItemTime = useMemo(() => {
    if (activeItems.length === 0) return 0;
    return activeItems[0].time;
  }, [activeItems]);

  const seekTo = useCallback(
    (targetSec: number) => {
      const clamped = Math.max(
        0,
        maxDuration > 0 ? Math.min(targetSec, maxDuration) : targetSec
      );
      setCurrentTime(clamped);
      const vid = videoRef.current;
      if (vid && videoUrl) {
        const vidLimit =
          Number.isFinite(vid.duration) && vid.duration > 0
            ? vid.duration
            : clamped;
        try {
          vid.currentTime = Math.max(0, Math.min(clamped, vidLimit));
        } catch {
          // Ignore seek errors before video metadata is ready
        }
      }
    },
    [maxDuration, videoUrl]
  );

  // Reset stage, working entries & seek to requested timestamp when payload changes
  useEffect(() => {
    setIsPlaying(false);
    setImportError(null);
    setTablePage(1);
    setEditingKey(null);
    setEditingText('');
    setUndoStack([]);
    setHideDeleted(false);
    setWorkingEntries(
      (payload?.items || []).map((item, idx) => ({
        key: `${item.id}__${idx}`,
        item,
        originalText: item.text,
        deleted: false,
      }))
    );
    if (payload && payload.items.length > 0) {
      const totalDur = Math.max(
        10,
        videoDuration ||
          payload.videoDuration ||
          payload.items[payload.items.length - 1].time + 10
      );
      const startAt =
        payload.initialSeekTime !== undefined
          ? Math.min(Math.max(0, payload.initialSeekTime + 0.6), totalDur)
          : videoUrl
            ? 0
            : Math.min(Math.max(0, payload.items[0].time + 1.5), totalDur);
      setCurrentTime(startAt);
      if (videoRef.current && videoUrl) {
        try {
          videoRef.current.pause();
          videoRef.current.currentTime = startAt;
        } catch {
          // Ignore if metadata not loaded
        }
      }
      setIptvRenderMode(
        Boolean(payload.iptvMeta) || payload.rawFormat === 'iptv-raw-v1'
      );
    } else if (!videoUrl) {
      setCurrentTime(0);
    }
  }, [payload]); // eslint-disable-line react-hooks/exhaustive-deps

  // Pause playback automatically if user leaves Preview tab
  useEffect(() => {
    if (!isActiveTab && isPlaying) {
      setIsPlaying(false);
      videoRef.current?.pause();
    }
  }, [isActiveTab, isPlaying]);

  // Keep HTMLVideoElement volume, mute & playbackRate synchronized
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !videoUrl) return;
    vid.muted = videoMuted;
    vid.volume = videoVolume;
    vid.playbackRate = playbackRate;
  }, [videoMuted, videoVolume, playbackRate, videoUrl]);

  // Synchronize HTMLVideoElement play/pause state
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !videoUrl) return;
    vid.playbackRate = playbackRate;
    if (isPlaying) {
      if (Math.abs(vid.currentTime - currentTime) > 0.35 && Number.isFinite(vid.duration)) {
        try {
          vid.currentTime = Math.max(0, Math.min(currentTime, vid.duration));
        } catch {
          // Ignore seek errors
        }
      }
      if (vid.paused) {
        void vid.play().catch(() => {
          setIsPlaying(false);
        });
      }
    } else if (!vid.paused) {
      vid.pause();
    }
  }, [isPlaying, videoUrl, playbackRate]); // eslint-disable-line react-hooks/exhaustive-deps

  // Smooth 60fps requestAnimationFrame playback loop (locked to video clock when video is loaded)
  useEffect(() => {
    if (!isPlaying || maxDuration <= 0) return;
    let rafId = 0;
    let lastTs = performance.now();
    const tick = (now: number) => {
      const vid = videoRef.current;
      if (videoUrl && vid) {
        setCurrentTime(vid.currentTime);
        if (vid.ended || (vid.duration > 0 && vid.currentTime >= vid.duration)) {
          setIsPlaying(false);
          return;
        }
        rafId = requestAnimationFrame(tick);
        return;
      }

      const dt = Math.min(0.1, (now - lastTs) / 1000) * playbackRate;
      lastTs = now;
      setCurrentTime((prev) => {
        const next = prev + dt;
        if (next >= maxDuration) {
          setIsPlaying(false);
          return maxDuration;
        }
        return next;
      });
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, maxDuration, playbackRate, videoUrl]);

  // Inline edit / delete / undo handlers
  const handleStartEdit = useCallback((entry: PreviewEntry) => {
    setIsPlaying(false);
    setEditingKey(entry.key);
    setEditingText(entry.item.text);
  }, []);

  const handleCommitEdit = useCallback(
    (entry: PreviewEntry) => {
      const cleaned = editingText.trim();
      if (!cleaned) {
        onNotify('弹幕内容不能为空；如需移除请点击「删除」', 'error');
        return;
      }
      setEditingKey(null);
      if (cleaned === entry.item.text && !entry.deleted) return;

      setUndoStack((prev) =>
        [
          ...prev,
          {
            key: entry.key,
            rowId: entry.item.id,
            prevText: entry.item.text,
            prevDeleted: entry.deleted,
          },
        ].slice(-80)
      );
      setWorkingEntries((prev) =>
        prev.map((e) =>
          e.key === entry.key
            ? { ...e, deleted: false, item: { ...e.item, text: cleaned } }
            : e
        )
      );
      if (canSyncToReview && payload?.originFileId && onSyncReviewEdit) {
        onSyncReviewEdit({
          nonce: Date.now() + Math.random(),
          fileId: payload.originFileId,
          rowId: entry.item.id,
          type: 'edit',
          text: cleaned,
        });
        onNotify('已修改弹幕并同步至审核工作台', 'success');
      } else {
        onNotify('已修改弹幕（可按 Ctrl+Z 撤销）', 'success');
      }
    },
    [editingText, canSyncToReview, payload, onSyncReviewEdit, onNotify]
  );

  const handleToggleDelete = useCallback(
    (entry: PreviewEntry) => {
      const nextDeleted = !entry.deleted;
      setEditingKey((curr) => (curr === entry.key ? null : curr));
      setUndoStack((prev) =>
        [
          ...prev,
          {
            key: entry.key,
            rowId: entry.item.id,
            prevText: entry.item.text,
            prevDeleted: entry.deleted,
          },
        ].slice(-80)
      );
      setWorkingEntries((prev) =>
        prev.map((e) =>
          e.key === entry.key ? { ...e, deleted: nextDeleted } : e
        )
      );
      if (canSyncToReview && payload?.originFileId && onSyncReviewEdit) {
        onSyncReviewEdit({
          nonce: Date.now() + Math.random(),
          fileId: payload.originFileId,
          rowId: entry.item.id,
          type: nextDeleted ? 'delete' : 'restore',
          text: entry.item.text,
        });
        onNotify(
          nextDeleted
            ? '已删除弹幕并同步至审核工作台'
            : '已恢复弹幕并同步至审核工作台',
          'info'
        );
      } else {
        onNotify(
          nextDeleted ? '已删除弹幕（可撤销或点恢复）' : '已恢复弹幕',
          'info'
        );
      }
    },
    [canSyncToReview, payload, onSyncReviewEdit, onNotify]
  );

  const handleUndo = useCallback(() => {
    setUndoStack((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1];
      setWorkingEntries((entries) =>
        entries.map((e) =>
          e.key === last.key
            ? {
                ...e,
                deleted: last.prevDeleted,
                item: { ...e.item, text: last.prevText },
              }
            : e
        )
      );
      if (canSyncToReview && payload?.originFileId && onSyncReviewEdit) {
        onSyncReviewEdit({
          nonce: Date.now() + Math.random(),
          fileId: payload.originFileId,
          rowId: last.rowId,
          type: last.prevDeleted ? 'delete' : 'restore',
          text: last.prevText,
        });
      }
      onNotify('已撤销上一步预览操作', 'info');
      return prev.slice(0, -1);
    });
  }, [canSyncToReview, payload, onSyncReviewEdit, onNotify]);

  // Reviewer keyboard playback & undo controls (Space: Play/Pause, Left/Right: -/+5s, M: Mute, Ctrl/Cmd+Z: Undo)
  useEffect(() => {
    if (!isActiveTab || (workingEntries.length === 0 && !videoUrl)) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTyping =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (isTyping) return;

      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'z') {
        if (undoStack.length > 0) {
          e.preventDefault();
          handleUndo();
        }
        return;
      }

      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === ' ') {
        e.preventDefault();
        setIsPlaying((playing) => !playing);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        seekTo(Math.max(0, currentTime - 5));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        seekTo(Math.min(maxDuration, currentTime + 5));
      } else if ((e.key === 'm' || e.key === 'M') && videoUrl) {
        e.preventDefault();
        setVideoMuted((m) => !m);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isActiveTab,
    workingEntries.length,
    videoUrl,
    currentTime,
    maxDuration,
    undoStack.length,
    handleUndo,
    seekTo,
  ]);

  const filteredEntries = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    return workingEntries.filter((entry) => {
      if (hideDeleted && entry.deleted) return false;
      const { item } = entry;
      if (!iptvRenderMode) {
        if (
          modeFilter === 'scroll' &&
          item.mode !== 1 &&
          item.mode !== 2 &&
          item.mode !== 3
        ) {
          return false;
        }
        if (modeFilter === 'top' && item.mode !== 5) return false;
        if (modeFilter === 'bottom' && item.mode !== 4) return false;
      }
      if (
        q &&
        !item.text.toLowerCase().includes(q) &&
        !entry.originalText.toLowerCase().includes(q) &&
        !item.uid.toLowerCase().includes(q) &&
        !formatSeconds(item.time).includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [workingEntries, hideDeleted, filterQuery, modeFilter, iptvRenderMode]);

  const filteredItems = useMemo(
    () => filteredEntries.filter((e) => !e.deleted).map((e) => e.item),
    [filteredEntries]
  );

  const totalTablePages = Math.max(
    1,
    Math.ceil(filteredEntries.length / TABLE_PAGE_SIZE)
  );
  const safeTablePage = Math.min(tablePage, totalTablePages);
  const pagedEntries = useMemo(() => {
    const start = (safeTablePage - 1) * TABLE_PAGE_SIZE;
    return filteredEntries.slice(start, start + TABLE_PAGE_SIZE);
  }, [filteredEntries, safeTablePage]);

  // Continuous collision-free track scheduler (IPTV 3-track or Standard 8-track)
  const { scheduled, droppedCount, trackCount } = useMemo(() => {
    const lanes = iptvRenderMode ? IPTV_TRACK_COUNT : FULL_TRACK_COUNT;
    const scrollDur = Math.max(4, settings.assConfig.scrollDuration || 9);
    const staticDur = Math.max(2, settings.assConfig.staticDuration || 5);
    const safeStageW = TV_VIRTUAL_W;

    const scrollTracks: Array<{
      startTime: number;
      endTime: number;
      width: number;
      speed: number;
    } | null> = new Array(lanes).fill(null);
    const topTrackEnds: number[] = new Array(lanes).fill(-9999);
    const bottomTrackEnds: number[] = new Array(4).fill(-9999);

    const out: ScheduledDanmu[] = [];
    let dropped = 0;

    for (let i = 0; i < filteredItems.length; i++) {
      const item = filteredItems[i];
      const renderMode: 'scroll' | 'top' | 'bottom' = iptvRenderMode
        ? 'scroll'
        : item.mode === 5
          ? 'top'
          : item.mode === 4
            ? 'bottom'
            : 'scroll';

      const renderColor = iptvRenderMode
        ? '#FFFFFF'
        : item.colorHex || '#FFFFFF';

      if (renderMode === 'top') {
        let chosen = -1;
        for (let l = 0; l < topTrackEnds.length; l++) {
          if (topTrackEnds[l] <= item.time) {
            chosen = l;
            break;
          }
        }
        if (chosen === -1) {
          if (dropOnOverflow) {
            dropped++;
            continue;
          }
          chosen = 0;
          for (let l = 1; l < topTrackEnds.length; l++) {
            if (topTrackEnds[l] < topTrackEnds[chosen]) chosen = l;
          }
        }
        topTrackEnds[chosen] = item.time + staticDur;
        out.push({
          item,
          key: `${item.id}-${i}`,
          renderMode: 'top',
          lane: chosen,
          startTime: item.time,
          endTime: item.time + staticDur,
          duration: staticDur,
          width: 0,
          speed: 0,
          renderColor,
        });
        continue;
      }

      if (renderMode === 'bottom') {
        let chosen = -1;
        for (let l = 0; l < bottomTrackEnds.length; l++) {
          if (bottomTrackEnds[l] <= item.time) {
            chosen = l;
            break;
          }
        }
        if (chosen === -1) {
          if (dropOnOverflow) {
            dropped++;
            continue;
          }
          chosen = 0;
          for (let l = 1; l < bottomTrackEnds.length; l++) {
            if (bottomTrackEnds[l] < bottomTrackEnds[chosen]) chosen = l;
          }
        }
        bottomTrackEnds[chosen] = item.time + staticDur;
        out.push({
          item,
          key: `${item.id}-${i}`,
          renderMode: 'bottom',
          lane: chosen,
          startTime: item.time,
          endTime: item.time + staticDur,
          duration: staticDur,
          width: 0,
          speed: 0,
          renderColor,
        });
        continue;
      }

      const width = measureDanmuWidth(item.text, tvFontPx);
      const speed = (safeStageW + width) / scrollDur;
      const headToLeftEdgeTime = safeStageW / speed;

      let chosen = -1;
      for (let l = 0; l < lanes; l++) {
        const prev = scrollTracks[l];
        if (!prev) {
          chosen = l;
          break;
        }
        const elapsed = item.time - prev.startTime;
        const prevTailX = safeStageW + prev.width - prev.speed * elapsed;
        const tailCleared = prevTailX <= safeStageW - TV_TRACK_GAP_PX;
        const noCatchUp = item.time + headToLeftEdgeTime >= prev.endTime;

        if (tailCleared && noCatchUp) {
          chosen = l;
          break;
        }
      }

      if (chosen === -1) {
        if (dropOnOverflow) {
          dropped++;
          continue;
        }
        let bestLane = 0;
        let minTailX = Infinity;
        for (let l = 0; l < lanes; l++) {
          const prev = scrollTracks[l]!;
          const tailX =
            safeStageW + prev.width - prev.speed * (item.time - prev.startTime);
          if (tailX < minTailX) {
            minTailX = tailX;
            bestLane = l;
          }
        }
        chosen = bestLane;
      }

      scrollTracks[chosen] = {
        startTime: item.time,
        endTime: item.time + scrollDur,
        width,
        speed,
      };

      out.push({
        item,
        key: `${item.id}-${i}`,
        renderMode: 'scroll',
        lane: chosen,
        startTime: item.time,
        endTime: item.time + scrollDur,
        duration: scrollDur,
        width,
        speed,
        renderColor,
      });
    }

    return { scheduled: out, droppedCount: dropped, trackCount: lanes };
  }, [
    filteredItems,
    iptvRenderMode,
    dropOnOverflow,
    tvFontPx,
    settings.assConfig,
  ]);

  const densityBuckets = useMemo(() => {
    const bucketCount = 60;
    const buckets = new Array<number>(bucketCount).fill(0);
    if (activeItems.length === 0 || maxDuration <= 0) return { buckets, peak: 1 };
    for (const item of activeItems) {
      const idx = Math.min(
        bucketCount - 1,
        Math.max(0, Math.floor((item.time / maxDuration) * bucketCount))
      );
      buckets[idx]++;
    }
    const peak = Math.max(1, ...buckets);
    return { buckets, peak };
  }, [activeItems, maxDuration]);

  const effectiveDanmuTime = currentTime + danmuOffset;

  const activeStageComments = useMemo(() => {
    const scrollDur = Math.max(4, settings.assConfig.scrollDuration || 9);
    const staticDur = Math.max(2, settings.assConfig.staticDuration || 5);
    const maxWindow = Math.max(scrollDur, staticDur);
    const minStartTime = effectiveDanmuTime - maxWindow;

    let lo = 0;
    let hi = scheduled.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (scheduled[mid].startTime < minStartTime) lo = mid + 1;
      else hi = mid;
    }

    const active: Array<ScheduledDanmu & { x: number }> = [];
    for (let i = lo; i < scheduled.length; i++) {
      const entry = scheduled[i];
      if (entry.startTime > effectiveDanmuTime) break;
      if (effectiveDanmuTime <= entry.endTime) {
        const elapsed = effectiveDanmuTime - entry.startTime;
        const virtualX =
          entry.renderMode === 'scroll'
            ? TV_VIRTUAL_W - entry.speed * elapsed
            : 0;
        active.push({ ...entry, x: virtualX * visualScale });
      }
    }
    return active;
  }, [scheduled, effectiveDanmuTime, visualScale, settings.assConfig]);

  const handleTogglePlay = () => {
    if (isPlaying) {
      setIsPlaying(false);
      videoRef.current?.pause();
      return;
    }
    let nextTime = currentTime;
    if (maxDuration > 0 && currentTime >= maxDuration - 0.2) {
      nextTime = videoUrl ? 0 : Math.max(0, firstItemTime);
      seekTo(nextTime);
    } else if (
      !videoUrl &&
      filteredItems.length > 0 &&
      currentTime + 1 < filteredItems[0].time
    ) {
      nextTime = Math.max(0, filteredItems[0].time);
      seekTo(nextTime);
    }
    const vid = videoRef.current;
    if (vid && videoUrl) {
      vid.playbackRate = playbackRate;
      if (Math.abs(vid.currentTime - nextTime) > 0.25 && Number.isFinite(vid.duration)) {
        try {
          vid.currentTime = Math.max(0, Math.min(nextTime, vid.duration));
        } catch {
          // Ignore seek errors
        }
      }
      void vid.play().catch(() => {
        // Fallback handled by state
      });
    }
    setIsPlaying(true);
  };

  const handleLoadVideoFile = useCallback(
    (file: File) => {
      if (videoUrlRef.current) {
        URL.revokeObjectURL(videoUrlRef.current);
      }
      const nextUrl = URL.createObjectURL(file);
      videoUrlRef.current = nextUrl;
      setIsPlaying(false);
      setVideoUrl(nextUrl);
      setVideoName(file.name);
      setVideoDuration(0);
      setImportError(null);
      onNotify(`已导入视频 ${file.name}，按空格可与弹幕同步播放`, 'success');
    },
    [onNotify]
  );

  const handleClearVideo = useCallback(() => {
    videoRef.current?.pause();
    setIsPlaying(false);
    if (videoUrlRef.current) {
      URL.revokeObjectURL(videoUrlRef.current);
      videoUrlRef.current = null;
    }
    setVideoUrl(null);
    setVideoName('');
    setVideoDuration(0);
    setDanmuOffset(0);
    onNotify('已移除预览视频', 'info');
  }, [onNotify]);

  const handleOpenLocalFile = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const allFiles = Array.from(files);
    const videoCandidate = allFiles.find((f) => isVideoFile(f));
    const danmuCandidate = allFiles.find((f) => !isVideoFile(f));

    if (videoCandidate) {
      handleLoadVideoFile(videoCandidate);
    }
    if (!danmuCandidate) return;

    const file = danmuCandidate;
    setImportError(null);
    const text = await file.text();
    const parsed = parseDanmuText(text);

    if (parsed.validationError) {
      setImportError(parsed.validationError);
      onNotify(parsed.validationError, 'error');
      return;
    }

    if (parsed.items.length === 0) {
      const msg =
        '未能从该文件中解析出有效弹幕（支持 iptv-danmu-raw/v1、danuni.json、B站 XML 与弹弹play JSON）';
      setImportError(msg);
      onNotify(msg, 'error');
      return;
    }

    const isIptv = Boolean(parsed.iptvMeta);
    onLoadLocalPayload({
      title: parsed.iptvMeta?.title || file.name.replace(/\.[^/.]+$/, ''),
      subtitle: parsed.iptvMeta?.episode || '本地导入文件',
      fileName: file.name,
      sourceLabel: parsed.iptvMeta?.source,
      animeId: parsed.iptvMeta?.anime_id,
      commentId: parsed.iptvMeta?.episode_id,
      keyword: parsed.iptvMeta?.keyword,
      rawText: text,
      rawFormat: isIptv
        ? 'iptv-raw-v1'
        : file.name.toLowerCase().endsWith('.xml')
          ? 'xml'
          : 'json',
      videoDuration: parsed.videoDuration,
      items: parsed.items,
      iptvMeta: parsed.iptvMeta,
    });
    onNotify(
      `已加载 ${file.name}（${parsed.items.length} 条弹幕${isIptv ? ` · ${IPTV_DANMU_RAW_FORMAT}` : ''}）`,
      'success'
    );
  };

  const handleSendCurrentToReview = () => {
    if (!payload || !onSendToReview) return;
    if (modifiedCount === 0 && deletedCount === 0) {
      onSendToReview(payload);
      return;
    }
    const stem = sanitizeFileName(
      payload.iptvMeta?.stem ||
        (payload.subtitle
          ? `${payload.title} - ${payload.subtitle}`
          : payload.title || 'danmu_export')
    );
    let updatedRawText = payload.rawText;
    if (payload.rawFormat === 'iptv-raw-v1' || payload.iptvMeta) {
      updatedRawText = serializeToIptvRawV1(
        activeItems,
        {
          code: payload.iptvMeta?.code,
          title: payload.iptvMeta?.title || payload.title || '未命名作品',
          episode: payload.iptvMeta?.episode || payload.subtitle || '第1集',
          stem,
          source: payload.iptvMeta?.source || payload.sourceLabel,
          episodeId: payload.iptvMeta?.episode_id ?? payload.commentId,
          animeId: payload.iptvMeta?.anime_id ?? payload.animeId,
          keyword: payload.iptvMeta?.keyword ?? payload.keyword,
          videoDuration: payload.videoDuration,
        },
        settings.iptvConfig
      ).json;
    } else if (payload.rawFormat === 'xml') {
      updatedRawText = serializeToBiliXml(activeItems);
    } else {
      updatedRawText = serializeToDdplayJson(activeItems);
    }

    onSendToReview({
      ...payload,
      rawText: updatedRawText,
      items: activeItems,
    });
  };

  const handleExport = () => {
    const list = exportFilteredOnly ? filteredItems : activeItems;
    if (list.length === 0) {
      onNotify('没有可导出的弹幕数据', 'error');
      return;
    }
    const stem = sanitizeFileName(
      payload?.iptvMeta?.stem ||
        (payload?.subtitle
          ? `${payload.title} - ${payload.subtitle}`
          : payload?.title || 'danmu_export')
    );

    let content = '';
    let ext = 'json';
    let mime = 'application/json;charset=utf-8';
    let exportedCount = list.length;

    switch (exportTarget) {
      case 'iptv-raw-v1': {
        const res = serializeToIptvRawV1(
          list,
          {
            code: payload?.iptvMeta?.code,
            title: payload?.iptvMeta?.title || payload?.title || '未命名作品',
            episode: payload?.iptvMeta?.episode || payload?.subtitle || '第1集',
            stem,
            source: payload?.iptvMeta?.source || payload?.sourceLabel,
            episodeId: payload?.iptvMeta?.episode_id ?? payload?.commentId,
            animeId: payload?.iptvMeta?.anime_id ?? payload?.animeId,
            keyword: payload?.iptvMeta?.keyword ?? payload?.keyword,
            videoDuration: payload?.videoDuration,
          },
          settings.iptvConfig
        );
        content = res.json;
        exportedCount = res.saved;
        ext = 'json';
        mime = 'application/json;charset=utf-8';
        break;
      }
      case 'xml':
        content = serializeToBiliXml(list);
        ext = 'xml';
        mime = 'application/xml;charset=utf-8';
        break;
      case 'json':
        content = serializeToDdplayJson(list);
        ext = 'json';
        mime = 'application/json;charset=utf-8';
        break;
      case 'dplayer.json':
        content = serializeToDplayerJson(list);
        ext = 'json';
        mime = 'application/json;charset=utf-8';
        break;
      case 'artplayer.json':
        content = serializeToArtplayerJson(list);
        ext = 'json';
        mime = 'application/json;charset=utf-8';
        break;
      case 'ass':
        content = convertToAss(list, settings.assConfig, stem);
        ext = 'ass';
        mime = 'text/plain;charset=utf-8';
        break;
    }

    const fileName = `${stem}.${ext}`;
    triggerBrowserDownload(content, fileName, mime);
    onNotify(`已导出 ${exportedCount} 条弹幕至 ${fileName}`, 'success');
  };

  const laneTopPx = (lane: number) =>
    Math.round((TV_TOP_MARGIN_PX + lane * tvLaneHeightPx) * visualScale);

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
        void handleOpenLocalFile(e.dataTransfer.files);
      }}
      className="flex flex-col h-full min-h-0"
    >
      {/* Top Action & Conversion Bar */}
      <div className="px-6 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] shrink-0 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          {payload?.originTab && onReturnOrigin && (
            <button
              type="button"
              onClick={() => onReturnOrigin(payload.originTab!)}
              className="h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              {payload.originTab === 'review' ? '返回弹幕审核' : '返回批注修订'}
            </button>
          )}
          <div className="min-w-0">
            <h1 className="text-base font-semibold text-slate-900 dark:text-slate-100 truncate">
              {payload ? payload.title : '弹幕滚动预览与格式转换'}
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums mt-0.5 truncate">
              {payload ? (
                <>
                  {payload.subtitle ? `${payload.subtitle} · ` : ''}
                  {payload.iptvMeta ? `${payload.iptvMeta.format} · ` : ''}
                  有效 {activeItems.length.toLocaleString()} 条
                  {modifiedCount > 0 ? ` · 已改 ${modifiedCount}` : ''}
                  {deletedCount > 0 ? ` · 已删 ${deletedCount}` : ''}
                  {' · '}筛选后 {filteredItems.length.toLocaleString()} 条 · 时长{' '}
                  {formatSeconds(maxDuration)}
                </>
              ) : (
                '拖入本地 IPTV JSON / B站 XML / 弹弹play JSON，模拟电视大屏顶部 3 轨滚动效果并一键送入审核或转换格式'
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <input
            ref={fileInputRef}
            type="file"
            accept=".xml,.json,.txt"
            onChange={(e) => {
              void handleOpenLocalFile(e.target.files);
              e.target.value = '';
            }}
            className="hidden"
          />
          <input
            ref={videoInputRef}
            type="file"
            accept="video/*,.mp4,.webm,.mkv,.mov,.m4v,.ogg"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) handleLoadVideoFile(file);
              e.target.value = '';
            }}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="h-9 px-3.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FileUp className="w-3.5 h-3.5" />
            打开本地弹幕
          </button>
          <button
            type="button"
            onClick={() => videoInputRef.current?.click()}
            className={`h-9 px-3.5 text-xs font-medium rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer border ${
              videoUrl
                ? 'text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 border-blue-200 dark:border-blue-800 hover:bg-blue-100 dark:hover:bg-blue-950/60'
                : 'text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
            }`}
          >
            <Film className="w-3.5 h-3.5" />
            {videoUrl ? '更换视频' : '导入视频'}
          </button>

          {workingEntries.length > 0 && (
            <>
              {payload && !payload.originTab && onSendToReview && (
                <button
                  type="button"
                  onClick={handleSendCurrentToReview}
                  className="h-9 px-3.5 text-xs font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 hover:bg-blue-100 dark:hover:bg-blue-950/60 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <ClipboardCheck className="w-3.5 h-3.5" />
                  导入到审核工作台
                </button>
              )}

              <select
                value={exportTarget}
                onChange={(e) =>
                  setExportTarget(e.target.value as ExportTarget)
                }
                aria-label="选择导出格式"
                className="h-9 px-2.5 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 cursor-pointer"
              >
                <option value="iptv-raw-v1">
                  IPTV 统一 JSON (iptv-danmu-raw/v1)
                </option>
                <option value="xml">XML（Bilibili 标准）</option>
                <option value="ass">ASS 字幕（防重叠排轨）</option>
                <option value="json">JSON（弹弹play）</option>
                <option value="dplayer.json">DPlayer JSON</option>
                <option value="artplayer.json">ArtPlayer JSON</option>
              </select>

              <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400 cursor-pointer whitespace-nowrap">
                <input
                  type="checkbox"
                  checked={exportFilteredOnly}
                  onChange={(e) => setExportFilteredOnly(e.target.checked)}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                仅导出筛选
              </label>

              <button
                type="button"
                onClick={handleExport}
                className="h-9 px-4 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                导出文件
              </button>
            </>
          )}
        </div>
      </div>

      {/* Validation Rejection Banner */}
      {importError && (
        <div className="mx-6 mt-4 px-4 py-3 text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-lg flex items-center gap-2 shrink-0">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{importError}</span>
        </div>
      )}

      {/* Optional IPTV Metadata Strip */}
      {payload?.iptvMeta && (
        <div className="px-6 py-2 border-b border-slate-200/80 dark:border-slate-800/80 bg-slate-50/70 dark:bg-[#0D131F] text-xs text-slate-600 dark:text-slate-400 flex flex-wrap items-center gap-x-2 gap-y-1 shrink-0 font-mono tabular-nums">
          <span className="text-slate-900 dark:text-slate-200 font-semibold">
            {payload.iptvMeta.format}
          </span>
          {payload.iptvMeta.code && (
            <>
              <span aria-hidden="true">·</span>
              <span>code {payload.iptvMeta.code}</span>
            </>
          )}
          {payload.iptvMeta.source && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-sans">{payload.iptvMeta.source}</span>
            </>
          )}
          {payload.iptvMeta.review_status && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-sans text-emerald-600 dark:text-emerald-400">
                {payload.iptvMeta.review_status}
              </span>
            </>
          )}
          {payload.iptvMeta.fetched_at && (
            <>
              <span aria-hidden="true">·</span>
              <span>时间 {payload.iptvMeta.fetched_at}</span>
            </>
          )}
        </div>
      )}

      {/* Main Content */}
      {workingEntries.length === 0 && !videoUrl ? (
        <div className="flex-1 flex items-center justify-center p-8">
          <div
            className={`max-w-lg w-full p-10 border border-dashed rounded-xl text-center space-y-4 transition-colors ${
              isDragOver
                ? 'border-blue-500 bg-blue-50/40 dark:bg-blue-950/20'
                : 'border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111827]'
            }`}
          >
            <Eye className="w-8 h-8 text-blue-600 dark:text-blue-400 mx-auto" />
            <div className="space-y-1.5">
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                拖入弹幕文件或本地视频，模拟真实大屏同步播放
              </h2>
              <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed">
                支持按 1920×1080 电视等比排轨模拟 IPTV 顶部 3 轨与标准 8 轨弹幕，并可载入本地 MP4 / WebM 视频同步校对时间轴与遮挡效果。
              </p>
            </div>
            <div className="flex items-center justify-center gap-2.5 flex-wrap">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="h-10 px-5 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-2 cursor-pointer"
              >
                <FileUp className="w-4 h-4" />
                选择本地弹幕文件
              </button>
              <button
                type="button"
                onClick={() => videoInputRef.current?.click()}
                className="h-10 px-4 text-sm font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg inline-flex items-center gap-2 cursor-pointer"
              >
                <Film className="w-4 h-4" />
                导入本地视频
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800">
          {/* Left Stage + Density Timeline */}
          <div className="lg:col-span-6 p-5 flex flex-col gap-4 bg-slate-50/50 dark:bg-[#0D131F] overflow-y-auto">
            <div
              ref={stageWrapperRef}
              className={
                isFullscreen
                  ? 'fixed inset-0 z-50 bg-[#05080F] p-5 flex flex-col justify-between gap-3'
                  : 'space-y-3'
              }
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-4">
                  <label
                    className={`inline-flex items-center gap-1.5 cursor-pointer select-none ${
                      isFullscreen
                        ? 'text-slate-200'
                        : 'text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={iptvRenderMode}
                      onChange={(e) => setIptvRenderMode(e.target.checked)}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                    />
                    IPTV 首版模式（顶部 3 轨 · 全白）
                  </label>
                  <label
                    className={`inline-flex items-center gap-1.5 cursor-pointer select-none ${
                      isFullscreen
                        ? 'text-slate-300'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={dropOnOverflow}
                      onChange={(e) => setDropOnOverflow(e.target.checked)}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                    />
                    满轨防重叠丢弃
                  </label>
                </div>
                <span
                  className={`font-mono tabular-nums shrink-0 ${
                    isFullscreen ? 'text-slate-300' : 'text-slate-500'
                  }`}
                >
                  {trackCount} 轨 · 同屏 {activeStageComments.length}
                  {droppedCount > 0 ? ` · 满轨丢弃 ${droppedCount}` : ''}
                </span>
              </div>

              <div
                ref={stageRef}
                onClick={handleTogglePlay}
                className={
                  isFullscreen
                    ? 'relative flex-1 w-full max-w-[calc((100vh-148px)*16/9)] mx-auto aspect-video rounded-lg bg-[#0B0F17] border border-slate-800 overflow-hidden select-none cursor-pointer'
                    : 'relative aspect-video w-full rounded-lg bg-[#0B0F17] border border-slate-800 overflow-hidden select-none cursor-pointer'
                }
              >
                {videoUrl && (
                  <video
                    ref={videoRef}
                    src={videoUrl}
                    playsInline
                    preload="metadata"
                    onLoadedMetadata={(e) => {
                      const vid = e.currentTarget;
                      const dur =
                        Number.isFinite(vid.duration) && vid.duration > 0
                          ? vid.duration
                          : 0;
                      setVideoDuration(dur);
                      vid.muted = videoMuted;
                      vid.volume = videoVolume;
                      vid.playbackRate = playbackRate;
                      if (currentTime > 0 && dur > 0) {
                        try {
                          vid.currentTime = Math.min(currentTime, dur);
                        } catch {
                          // Ignore seek errors
                        }
                      }
                    }}
                    onEnded={() => setIsPlaying(false)}
                    onError={() => {
                      setIsPlaying(false);
                      onNotify(
                        '浏览器暂不支持该视频编码格式，建议转换为 H.264 MP4 或 WebM 后导入',
                        'error'
                      );
                    }}
                    className="absolute inset-0 w-full h-full object-contain bg-black pointer-events-none"
                  />
                )}

                {iptvRenderMode && (
                  <div
                    className={`pointer-events-none absolute inset-x-0 top-0 border-b border-dashed ${
                      videoUrl ? 'border-white/20' : 'border-slate-700/60'
                    }`}
                    style={{ height: `${laneTopPx(IPTV_TRACK_COUNT) + 4}px` }}
                  >
                    {[0, 1, 2].map((l) => (
                      <div
                        key={l}
                        style={{
                          top: `${laneTopPx(l)}px`,
                          lineHeight: `${renderLineHeightPx}px`,
                        }}
                        className={`absolute left-2 text-[10px] font-mono ${
                          videoUrl ? 'text-white/40' : 'text-slate-600/70'
                        }`}
                      >
                        T{l + 1}
                      </div>
                    ))}
                  </div>
                )}

                {!videoUrl && activeStageComments.length === 0 && (
                  <div className="absolute inset-0 flex items-center justify-center text-xs text-slate-400 px-6 text-center">
                    当前时间点（{formatSeconds(currentTime)}）无弹幕，按空格播放、点击右侧任意弹幕跳转，或导入本地视频同步预览
                  </div>
                )}

                {activeStageComments.map((entry) => {
                  const topPx = laneTopPx(entry.lane);
                  if (entry.renderMode === 'top') {
                    return (
                      <span
                        key={entry.key}
                        style={{
                          top: `${topPx}px`,
                          color: entry.renderColor,
                          fontSize: `${renderFontPx}px`,
                          lineHeight: `${renderLineHeightPx}px`,
                        }}
                        className="absolute left-1/2 -translate-x-1/2 font-medium whitespace-nowrap drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)] will-change-transform"
                      >
                        {entry.item.text}
                      </span>
                    );
                  }
                  if (entry.renderMode === 'bottom') {
                    return (
                      <span
                        key={entry.key}
                        style={{
                          bottom: `${Math.round((24 + entry.lane * tvLaneHeightPx) * visualScale)}px`,
                          color: entry.renderColor,
                          fontSize: `${renderFontPx}px`,
                          lineHeight: `${renderLineHeightPx}px`,
                        }}
                        className="absolute left-1/2 -translate-x-1/2 font-medium whitespace-nowrap drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)] will-change-transform"
                      >
                        {entry.item.text}
                      </span>
                    );
                  }
                  return (
                    <span
                      key={entry.key}
                      style={{
                        top: `${topPx}px`,
                        left: 0,
                        transform: `translate3d(${entry.x.toFixed(1)}px, 0, 0)`,
                        color: entry.renderColor,
                        fontSize: `${renderFontPx}px`,
                        lineHeight: `${renderLineHeightPx}px`,
                      }}
                      className="absolute font-medium whitespace-nowrap drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)] will-change-transform"
                    >
                      {entry.item.text}
                    </span>
                  );
                })}

                <div className="absolute bottom-2 left-2.5 text-[11px] font-mono text-slate-400">
                  {iptvRenderMode
                    ? `1080p 顶部 3 轨 · ${tvFontPx}px`
                    : `1080p 标准 8 轨 · ${tvFontPx}px`}
                </div>
                <div
                  className="absolute bottom-2 right-2.5 flex items-center gap-1.5"
                  onClick={(e) => e.stopPropagation()}
                >
                  <span className="text-[11px] font-mono tabular-nums text-slate-200 bg-black/60 px-2 py-0.5 rounded">
                    {formatSeconds(currentTime)} / {formatSeconds(maxDuration)}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleToggleFullscreen()}
                    title={isFullscreen ? '退出全屏 (ESC)' : '全屏预览电视效果'}
                    className="p-1 text-slate-200 hover:text-white bg-black/60 hover:bg-black/80 rounded cursor-pointer"
                  >
                    {isFullscreen ? (
                      <Minimize2 className="w-3.5 h-3.5" />
                    ) : (
                      <Maximize2 className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>
              </div>

              {/* Scrubber Controls */}
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={handleTogglePlay}
                  title="播放 / 暂停 (空格)"
                  className="h-9 px-3.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 shrink-0 whitespace-nowrap cursor-pointer"
                >
                  {isPlaying ? (
                    <>
                      <Pause className="w-3.5 h-3.5" />
                      暂停
                    </>
                  ) : (
                    <>
                      <Play className="w-3.5 h-3.5" />
                      播放预览
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    seekTo(videoUrl ? 0 : Math.max(0, firstItemTime - danmuOffset))
                  }
                  title={videoUrl ? '回到视频开头' : '回到首条弹幕时间点'}
                  className="h-9 px-2.5 text-xs text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg inline-flex items-center shrink-0 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
                <input
                  type="range"
                  min={0}
                  max={maxDuration}
                  step={0.1}
                  value={currentTime}
                  onChange={(e) => seekTo(Number(e.target.value))}
                  aria-label="预览时间轴进度条"
                  className="flex-1 accent-blue-600"
                />
                <button
                  type="button"
                  onClick={() =>
                    setPlaybackRate((r) =>
                      r === 1 ? 1.5 : r === 1.5 ? 2 : r === 2 ? 4 : 1
                    )
                  }
                  title="切换播放倍速"
                  className="h-9 px-2.5 text-xs font-mono tabular-nums text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg shrink-0 cursor-pointer"
                >
                  {playbackRate}x
                </button>
                <button
                  type="button"
                  onClick={() => void handleToggleFullscreen()}
                  className="h-9 px-3 text-xs text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg inline-flex items-center gap-1 shrink-0 whitespace-nowrap cursor-pointer"
                >
                  {isFullscreen ? (
                    <>
                      <Minimize2 className="w-3.5 h-3.5" />
                      退出
                    </>
                  ) : (
                    <>
                      <Maximize2 className="w-3.5 h-3.5" />
                      全屏
                    </>
                  )}
                </button>
              </div>

              {/* Synchronized Local Video Bar */}
              {videoUrl && (
                <div
                  className={`px-3 py-2 rounded-lg border flex flex-wrap items-center justify-between gap-2 text-xs ${
                    isFullscreen
                      ? 'bg-slate-900/90 border-slate-700 text-slate-200'
                      : 'bg-white dark:bg-[#111827] border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <Film className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
                    <span className="truncate font-medium" title={videoName}>
                      {videoName}
                    </span>
                    {videoDuration > 0 && (
                      <span className="font-mono tabular-nums text-slate-400 shrink-0">
                        {formatSeconds(videoDuration)}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-3 shrink-0 flex-wrap">
                    <div className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setVideoMuted((m) => !m)}
                        title={videoMuted ? '取消静音 (M)' : '静音 (M)'}
                        className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
                      >
                        {videoMuted || videoVolume === 0 ? (
                          <VolumeX className="w-3.5 h-3.5" />
                        ) : (
                          <Volume2 className="w-3.5 h-3.5" />
                        )}
                      </button>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        value={videoMuted ? 0 : videoVolume}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          setVideoVolume(v);
                          if (v > 0 && videoMuted) setVideoMuted(false);
                        }}
                        aria-label="视频音量"
                        className="w-16 accent-blue-600"
                      />
                    </div>

                    <div className="inline-flex items-center gap-1 font-mono tabular-nums">
                      <span className="font-sans text-slate-500 dark:text-slate-400">
                        弹幕偏移
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setDanmuOffset((o) => Number((o - 0.5).toFixed(1)))
                        }
                        title="弹幕延后 0.5 秒"
                        className="h-6 px-1.5 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        -0.5s
                      </button>
                      <button
                        type="button"
                        onClick={() => setDanmuOffset(0)}
                        title="点击归零偏移"
                        className={`h-6 px-1.5 rounded cursor-pointer ${
                          danmuOffset !== 0
                            ? 'text-blue-600 dark:text-blue-400 font-medium'
                            : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {danmuOffset > 0
                          ? `+${danmuOffset.toFixed(1)}s`
                          : `${danmuOffset.toFixed(1)}s`}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setDanmuOffset((o) => Number((o + 0.5).toFixed(1)))
                        }
                        title="弹幕提前 0.5 秒"
                        className="h-6 px-1.5 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        +0.5s
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={handleClearVideo}
                      title="移除视频，恢复纯弹幕模拟"
                      className="p-1 rounded hover:bg-red-50 dark:hover:bg-red-950/40 text-slate-400 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Density Timeline Histogram */}
            <div className="p-4 bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-lg space-y-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-slate-800 dark:text-slate-200">
                  弹幕时间密度分布（点击柱体跳转，← / → 快退快进 5 秒）
                </span>
                <span className="font-mono tabular-nums text-slate-500">
                  峰值 {densityBuckets.peak} 条/段
                </span>
              </div>
              <div className="h-24 flex items-end gap-[2px] pt-2">
                {densityBuckets.buckets.map((count, idx) => {
                  const pct = Math.max(
                    4,
                    Math.round((count / densityBuckets.peak) * 100)
                  );
                  const bucketSec =
                    (idx / densityBuckets.buckets.length) * maxDuration;
                  const isCurrent =
                    Math.abs(currentTime - bucketSec) <
                    maxDuration / densityBuckets.buckets.length;
                  return (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => seekTo(bucketSec + 0.5)}
                      title={`${formatSeconds(bucketSec)} · ${count} 条弹幕`}
                      style={{ height: `${pct}%` }}
                      className={`flex-1 rounded-t-xs transition-colors cursor-pointer ${
                        isCurrent
                          ? 'bg-blue-600'
                          : 'bg-slate-300 dark:bg-slate-700 hover:bg-blue-400 dark:hover:bg-blue-500'
                      }`}
                    />
                  );
                })}
              </div>
              <div className="flex justify-between text-[11px] font-mono tabular-nums text-slate-400">
                <span>00:00</span>
                <span>{formatSeconds(maxDuration / 2)}</span>
                <span>{formatSeconds(maxDuration)}</span>
              </div>
            </div>
          </div>

          {/* Right Time-Synced Danmaku Table */}
          <div className="lg:col-span-6 flex flex-col min-h-0 bg-white dark:bg-[#111827]">
            <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2.5 shrink-0">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={filterQuery}
                  onChange={(e) => {
                    setFilterQuery(e.target.value);
                    setTablePage(1);
                  }}
                  placeholder="搜索弹幕内容、时间或发送者 ID…"
                  className="w-full h-8 pl-8 pr-3 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600/25 focus:border-blue-600"
                />
              </div>

              <div className="flex items-center gap-2.5 flex-wrap">
                {deletedCount > 0 && (
                  <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400 cursor-pointer whitespace-nowrap select-none">
                    <input
                      type="checkbox"
                      checked={hideDeleted}
                      onChange={(e) => {
                        setHideDeleted(e.target.checked);
                        setTablePage(1);
                      }}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                    />
                    隐藏已删 ({deletedCount})
                  </label>
                )}

                {undoStack.length > 0 && (
                  <button
                    type="button"
                    onClick={handleUndo}
                    title="撤销上一步修改或删除 (Ctrl+Z)"
                    className="h-8 px-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Undo2 className="w-3.5 h-3.5" />
                    撤销
                  </button>
                )}

                {!iptvRenderMode && (
                  <div className="inline-flex items-center p-0.5 bg-slate-100 dark:bg-slate-800 rounded-lg text-xs">
                    {(
                      [
                        ['all', '全部'],
                        ['scroll', '滚动'],
                        ['top', '顶部'],
                        ['bottom', '底部'],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => {
                          setModeFilter(id);
                          setTablePage(1);
                        }}
                        className={`px-2.5 py-1 rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                          modeFilter === id
                            ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white font-medium shadow-xs'
                            : 'text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto">
              {workingEntries.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center p-8 text-center space-y-3">
                  <FileUp className="w-7 h-7 text-slate-400" />
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                      视频已就绪，请导入弹幕文件叠加预览
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      可直接拖入 IPTV JSON / B站 XML / 弹弹play JSON 文件到当前窗口
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="h-9 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <FileUp className="w-3.5 h-3.5" />
                    打开本地弹幕
                  </button>
                </div>
              ) : (
              <table className="w-full text-left border-collapse">
                <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
                  <tr>
                    <th className="w-20 px-4 py-2.5 font-mono font-medium">
                      时间点
                    </th>
                    <th className="w-14 py-2.5 font-medium">模式</th>
                    <th className="w-24 py-2.5 font-mono font-medium">颜色</th>
                    <th className="py-2.5 pr-4 font-medium">
                      弹幕正文（单击跳转预览，双击修改或删除）
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                  {pagedEntries.map((entry) => {
                    const { item } = entry;
                    const isEditing = editingKey === entry.key;
                    const isModified =
                      !entry.deleted && item.text !== entry.originalText;
                    const isNearPlayhead =
                      !entry.deleted &&
                      effectiveDanmuTime >= item.time &&
                      effectiveDanmuTime - item.time <= 4;
                    return (
                      <tr
                        key={entry.key}
                        onClick={() => {
                          if (!isEditing) {
                            seekTo(Math.max(0, item.time - danmuOffset + 0.6));
                          }
                        }}
                        className={`group cursor-pointer transition-colors ${
                          entry.deleted
                            ? 'bg-red-50/40 dark:bg-red-950/15 hover:bg-red-50/70 dark:hover:bg-red-950/25'
                            : isNearPlayhead
                              ? 'bg-blue-50/80 dark:bg-blue-950/35'
                              : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                        }`}
                      >
                        <td className="px-4 py-2.5 font-mono text-xs tabular-nums text-blue-600 dark:text-blue-400 align-top">
                          {formatSeconds(item.time)}
                        </td>
                        <td className="py-2.5 text-xs text-slate-500 dark:text-slate-400 align-top">
                          {iptvRenderMode ? '滚动' : getDanmuModeLabel(item.mode)}
                        </td>
                        <td className="py-2.5 font-mono text-xs text-slate-500 dark:text-slate-400 align-top">
                          <span className="inline-flex items-center gap-1.5">
                            <span
                              style={{
                                backgroundColor: iptvRenderMode
                                  ? '#FFFFFF'
                                  : item.colorHex,
                              }}
                              className="w-2.5 h-2.5 rounded-xs border border-slate-300 dark:border-slate-600 shrink-0"
                            />
                            {iptvRenderMode ? '#FFFFFF' : item.colorHex}
                          </span>
                        </td>
                        <td
                          onDoubleClick={(e) => {
                            e.stopPropagation();
                            handleStartEdit(entry);
                          }}
                          className="py-2 pr-4 align-top"
                        >
                          {isEditing ? (
                            <div
                              onClick={(e) => e.stopPropagation()}
                              className="flex items-center gap-1.5"
                            >
                              <input
                                type="text"
                                autoFocus
                                value={editingText}
                                onChange={(e) => setEditingText(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    handleCommitEdit(entry);
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault();
                                    setEditingKey(null);
                                  }
                                }}
                                aria-label="编辑弹幕正文"
                                className="flex-1 min-w-0 h-8 px-2.5 text-[14px] bg-white dark:bg-slate-900 border border-blue-500 rounded-md text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600/25"
                              />
                              <button
                                type="button"
                                onClick={() => handleCommitEdit(entry)}
                                title="保存修改 (Enter)"
                                className="h-8 px-2.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                              >
                                <Check className="w-3.5 h-3.5" />
                                保存
                              </button>
                              <button
                                type="button"
                                onClick={() => handleToggleDelete(entry)}
                                title={entry.deleted ? '恢复该条弹幕' : '删除该条弹幕'}
                                className={`h-8 px-2.5 text-xs font-medium rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer ${
                                  entry.deleted
                                    ? 'text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-100'
                                    : 'text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 hover:bg-red-100'
                                }`}
                              >
                                {entry.deleted ? (
                                  <>
                                    <RotateCcw className="w-3.5 h-3.5" />
                                    恢复
                                  </>
                                ) : (
                                  <>
                                    <Trash2 className="w-3.5 h-3.5" />
                                    删除
                                  </>
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingKey(null)}
                                title="取消 (Esc)"
                                className="h-8 w-8 text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md inline-flex items-center justify-center shrink-0 cursor-pointer"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          ) : (
                            <div className="flex items-start justify-between gap-2">
                              <div
                                title={
                                  isModified
                                    ? `原文：${entry.originalText}（双击继续修改或删除）`
                                    : '单击跳转预览，双击修改或删除'
                                }
                                className="min-w-0 flex-1"
                              >
                                <span
                                  className={`text-[14px] leading-snug break-words ${
                                    entry.deleted
                                      ? 'line-through text-slate-400 dark:text-slate-500'
                                      : 'text-slate-900 dark:text-slate-100'
                                  }`}
                                >
                                  {item.text}
                                </span>
                                {isModified && (
                                  <span className="ml-2 text-[11px] font-medium text-amber-600 dark:text-amber-400 whitespace-nowrap">
                                    已改
                                  </span>
                                )}
                                {entry.deleted && (
                                  <span className="ml-2 text-[11px] font-medium text-red-600 dark:text-red-400 whitespace-nowrap">
                                    已删
                                  </span>
                                )}
                              </div>

                              <div
                                onClick={(e) => e.stopPropagation()}
                                className={`flex items-center gap-1 shrink-0 transition-opacity ${
                                  entry.deleted
                                    ? 'opacity-100'
                                    : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
                                }`}
                              >
                                <button
                                  type="button"
                                  onClick={() => handleStartEdit(entry)}
                                  title="修改弹幕正文"
                                  className="p-1 text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/40 rounded cursor-pointer"
                                >
                                  <Pencil className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleToggleDelete(entry)}
                                  title={entry.deleted ? '恢复弹幕' : '删除弹幕'}
                                  className={`p-1 rounded cursor-pointer ${
                                    entry.deleted
                                      ? 'text-emerald-600 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/40'
                                      : 'text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40'
                                  }`}
                                >
                                  {entry.deleted ? (
                                    <RotateCcw className="w-3.5 h-3.5" />
                                  ) : (
                                    <Trash2 className="w-3.5 h-3.5" />
                                  )}
                                </button>
                              </div>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              )}
            </div>

            {/* Clean Table Pagination Footer */}
            <div className="px-5 py-2.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0D131F] flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 shrink-0 tabular-nums">
              <span>
                第{' '}
                {filteredEntries.length === 0
                  ? 0
                  : (safeTablePage - 1) * TABLE_PAGE_SIZE + 1}{' '}
                -{' '}
                {Math.min(
                  safeTablePage * TABLE_PAGE_SIZE,
                  filteredEntries.length
                )}{' '}
                条，共 {filteredEntries.length.toLocaleString()} 条
                {canSyncToReview && (modifiedCount > 0 || deletedCount > 0)
                  ? ' · 修改已自动同步至审核工作台'
                  : ''}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={safeTablePage <= 1}
                  onClick={() => setTablePage((p) => Math.max(1, p - 1))}
                  className="h-7 px-2.5 border border-slate-200 dark:border-slate-700 rounded-md bg-white dark:bg-slate-900 disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  上一页
                </button>
                <span className="font-mono">
                  {safeTablePage} / {totalTablePages}
                </span>
                <button
                  type="button"
                  disabled={safeTablePage >= totalTablePages}
                  onClick={() =>
                    setTablePage((p) => Math.min(totalTablePages, p + 1))
                  }
                  className="h-7 px-2.5 border border-slate-200 dark:border-slate-700 rounded-md bg-white dark:bg-slate-900 disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
                >
                  下一页
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

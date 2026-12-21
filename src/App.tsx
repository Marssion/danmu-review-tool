import React, { useCallback, useEffect, useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import type {
  ActiveTab,
  AppSettings,
  DanmuInspectionPayload,
  PreviewSyncAction,
} from './types/danmu';
import { loadSettings, saveSettings } from './lib/storage';
import { DanmuReviewView } from './components/DanmuReviewView';
import { InspectorView } from './components/InspectorView';
import { ReviewPatchView } from './components/ReviewPatchView';

interface ToastState {
  id: number;
  message: string;
  tone: 'info' | 'success' | 'error';
}

export interface IncomingReviewFile {
  nonce: number;
  fileName: string;
  rawText: string;
}

const NAV_TABS: Array<{
  id: ActiveTab;
  label: string;
  shortcut: string;
}> = [
  { id: 'review', label: '弹幕审核', shortcut: 'Alt+1' },
  { id: 'preview', label: '弹幕预览', shortcut: 'Alt+2' },
  { id: 'patch', label: '批注修订', shortcut: 'Alt+3' },
];

export default function App() {
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  const [activeTab, setActiveTab] = useState<ActiveTab>('review');

  const [inspectionPayload, setInspectionPayload] =
    useState<DanmuInspectionPayload | null>(null);
  const [incomingReviewFile, setIncomingReviewFile] =
    useState<IncomingReviewFile | null>(null);
  const [previewSyncAction, setPreviewSyncAction] =
    useState<PreviewSyncAction | null>(null);

  const [reviewStatus, setReviewStatus] = useState<{
    label: string;
    running: boolean;
  } | null>(null);
  const [patchStatus, setPatchStatus] = useState<{
    label: string;
    running: boolean;
  } | null>(null);

  const [toast, setToast] = useState<ToastState | null>(null);

  // Sync theme to document root & persist
  useEffect(() => {
    const root = document.documentElement;
    if (settings.theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    saveSettings(settings);
  }, [settings]);

  // Quick tab switching shortcuts (Alt+1 / Alt+2 / Alt+3)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === '1') {
        e.preventDefault();
        setActiveTab('review');
      } else if (e.key === '2') {
        e.preventDefault();
        setActiveTab('preview');
      } else if (e.key === '3') {
        e.preventDefault();
        setActiveTab('patch');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const notify = useCallback(
    (message: string, tone: 'info' | 'success' | 'error' = 'info') => {
      const id = Date.now();
      setToast({ id, message, tone });
      window.setTimeout(() => {
        setToast((curr) => (curr?.id === id ? null : curr));
      }, 3600);
    },
    []
  );

  const handleOpenPreview = useCallback((payload: DanmuInspectionPayload) => {
    setInspectionPayload(payload);
    setActiveTab('preview');
  }, []);

  const handleSendToReview = useCallback(
    (payload: DanmuInspectionPayload) => {
      const ext = payload.rawFormat === 'xml' ? 'xml' : 'json';
      const fileName =
        payload.fileName ||
        `${payload.title || '弹幕文件'}${payload.subtitle ? ` - ${payload.subtitle}` : ''}.${ext}`;
      setIncomingReviewFile({
        nonce: Date.now(),
        fileName,
        rawText: payload.rawText,
      });
      setActiveTab('review');
    },
    []
  );

  const handleReturnFromPreview = useCallback((target: 'review' | 'patch') => {
    setActiveTab(target);
  }, []);

  const toggleTheme = () => {
    setSettings((prev) => ({
      ...prev,
      theme: prev.theme === 'dark' ? 'light' : 'dark',
    }));
  };

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col bg-[#F8FAFC] dark:bg-[#0B0F17] text-slate-900 dark:text-slate-100">
      {/* Clean 3-Zone Top Bar: Wordmark — 3 Core Tabs — Theme Switch */}
      <header className="h-14 px-6 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] flex items-center justify-between gap-8 shrink-0">
        {/* Zone 1: Single-element Brand Wordmark */}
        <span className="font-display text-base font-bold tracking-tight text-slate-900 dark:text-white whitespace-nowrap shrink-0">
          弹幕审核
        </span>

        {/* Zone 2: Clean Text Navigation Tabs */}
        <nav
          aria-label="主工作区切换"
          className="flex items-center gap-7 h-full overflow-x-auto"
        >
          {NAV_TABS.map((tab) => {
            const isActive = activeTab === tab.id;
            const statusText =
              tab.id === 'review'
                ? reviewStatus?.label
                : tab.id === 'patch'
                  ? patchStatus?.label
                  : null;
            return (
              <button
                key={tab.id}
                type="button"
                title={`${tab.label} (${tab.shortcut})`}
                onClick={() => setActiveTab(tab.id)}
                className={`relative h-full inline-flex items-center gap-2 text-sm transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:text-blue-600 dark:focus-visible:text-blue-400 ${
                  isActive
                    ? 'text-slate-900 dark:text-white font-semibold'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 font-medium'
                }`}
              >
                <span>{tab.label}</span>
                {statusText && (
                  <span className="text-xs font-mono tabular-nums text-slate-400 dark:text-slate-500 font-normal">
                    {statusText}
                  </span>
                )}
                {isActive && (
                  <span className="absolute bottom-0 inset-x-0 h-[2px] bg-blue-600 dark:bg-blue-500" />
                )}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: Single Utility Action (Theme Toggle for Long Review Shifts) */}
        <div className="flex items-center shrink-0">
          <button
            type="button"
            onClick={toggleTheme}
            aria-label={settings.theme === 'dark' ? '切换浅色外观' : '切换深色外观'}
            className="h-9 px-3.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {settings.theme === 'dark' ? (
              <>
                <Sun className="w-3.5 h-3.5 text-amber-400" />
                浅色模式
              </>
            ) : (
              <>
                <Moon className="w-3.5 h-3.5 text-slate-500" />
                护眼深色
              </>
            )}
          </button>
        </div>
      </header>

      {/* Main Full-Height Workspace Viewport */}
      <main className="flex-1 min-h-0 overflow-hidden">
        <div className={activeTab === 'review' ? 'h-full w-full' : 'hidden'}>
          <DanmuReviewView
            settings={settings}
            isActiveTab={activeTab === 'review'}
            incomingFile={incomingReviewFile}
            previewSyncAction={previewSyncAction}
            onPreviewFile={handleOpenPreview}
            onActiveStatusChange={setReviewStatus}
            onNotify={notify}
          />
        </div>

        <div className={activeTab === 'preview' ? 'h-full w-full' : 'hidden'}>
          <InspectorView
            payload={inspectionPayload}
            settings={settings}
            isActiveTab={activeTab === 'preview'}
            onLoadLocalPayload={setInspectionPayload}
            onSendToReview={handleSendToReview}
            onReturnOrigin={handleReturnFromPreview}
            onSyncReviewEdit={setPreviewSyncAction}
            onNotify={notify}
          />
        </div>

        <div className={activeTab === 'patch' ? 'h-full w-full' : 'hidden'}>
          <ReviewPatchView
            settings={settings}
            onPreviewFile={handleOpenPreview}
            onActiveStatusChange={setPatchStatus}
            onNotify={notify}
          />
        </div>
      </main>

      {/* Non-intrusive Toast Feedback */}
      {toast && (
        <div
          role="status"
          className={`fixed bottom-5 right-5 z-50 px-4 py-2.5 text-xs font-medium rounded-lg shadow-lg border transition-opacity max-w-md ${
            toast.tone === 'error'
              ? 'bg-red-600 text-white border-red-700'
              : toast.tone === 'success'
                ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 border-slate-800 dark:border-slate-200'
                : 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border-slate-200 dark:border-slate-700'
          }`}
        >
          {toast.message}
        </div>
      )}
    </div>
  );
}

import type { AppSettings } from '../types/danmu';

const SETTINGS_KEY = 'danmubox_settings_v1';

export const DEFAULT_SETTINGS: AppSettings = {
  defaultFormat: 'iptv-raw-v1',
  theme: 'light',
  assConfig: {
    resolutionX: 1920,
    resolutionY: 1080,
    fontName: 'PingFang SC',
    fontSize: 42,
    opacity: 0.85,
    scrollDuration: 10,
    staticDuration: 5,
    outline: 1.5,
    displayAreaRatio: 0.75,
  },
  iptvConfig: {
    maxComments: 0,
    timeDecimals: 3,
    normalizePlaceholderFields: true,
    includeProvenance: true,
    maxTextLength: 100,
  },
};

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      assConfig: {
        ...DEFAULT_SETTINGS.assConfig,
        ...(parsed.assConfig || {}),
      },
      iptvConfig: {
        ...DEFAULT_SETTINGS.iptvConfig,
        ...(parsed.iptvConfig || {}),
      },
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: AppSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage quota errors
  }
}

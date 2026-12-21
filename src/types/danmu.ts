export type DanmuFormatId =
  | 'iptv-raw-v1'
  | 'xml'
  | 'json'
  | 'ass'
  | 'bili.xml'
  | 'ddplay.json'
  | 'dplayer.json'
  | 'artplayer.json'
  | 'baha.json'
  | 'danuni.json'
  | 'danuni.binpb'
  | 'vod.json';

export interface DanmuFormatOption {
  id: DanmuFormatId;
  label: string;
  extension: string;
  mimeType: string;
  description: string;
  apiFormatParam: string;
  clientConverted?: boolean;
  isBinary?: boolean;
}

export interface AssExportConfig {
  resolutionX: number;
  resolutionY: number;
  fontName: string;
  fontSize: number;
  opacity: number; // 0.1 - 1.0
  scrollDuration: number; // seconds
  staticDuration: number; // seconds
  outline: number;
  displayAreaRatio: number; // 0.25 - 1.0
}

export interface IptvExportConfig {
  maxComments: number; // 0 = unlimited
  timeDecimals: 2 | 3;
  normalizePlaceholderFields: boolean;
  includeProvenance: boolean;
  maxTextLength: number; // strictly <= 100
}

export interface IptvRawMeta {
  format: string;
  code?: string;
  review_status?: string;
  reviewed?: boolean;
  reviewed_at?: string;
  title: string;
  episode: string;
  stem?: string;
  source?: string;
  episode_id?: number;
  anime_id?: number;
  keyword?: string;
  fetched_at?: string;
  downloaded?: number;
  saved?: number;
  sampled?: boolean;
}

export interface AppSettings {
  defaultFormat: DanmuFormatId;
  theme: 'light' | 'dark';
  assConfig: AssExportConfig;
  iptvConfig: IptvExportConfig;
}

export interface ParsedDanmuItem {
  id: string;
  time: number; // seconds
  mode: number; // 1=scroll, 4=bottom, 5=top, others=special
  color: number; // decimal RGB
  colorHex: string;
  uid: string;
  text: string;
}

export interface DanmuInspectionPayload {
  title: string;
  subtitle?: string;
  sourceLabel?: string;
  animeId?: number;
  commentId?: number;
  keyword?: string;
  videoDuration?: number;
  rawText: string;
  rawFormat: DanmuFormatId;
  items: ParsedDanmuItem[];
  iptvMeta?: IptvRawMeta;
  /** Optional initial seek position when launched from a specific danmu row in Review or Patch view */
  initialSeekTime?: number;
  /** Optional origin tab to offer a quick "Return to Review / Patch" button */
  originTab?: 'review' | 'patch';
  /** Optional origin review file id to sync edits/deletions made in Preview back to Review */
  originFileId?: string;
  /** Original file name for seamless sending into Review queue */
  fileName?: string;
}

export interface PreviewSyncAction {
  nonce: number;
  fileId: string;
  rowId: string;
  type: 'edit' | 'delete' | 'restore';
  text?: string;
}

export type ActiveTab = 'review' | 'preview' | 'patch';

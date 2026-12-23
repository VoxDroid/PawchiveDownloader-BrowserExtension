/** Hooks the active panel view registers for keyboard shortcuts. */
export const panel: {
  quickDownload?: () => void;
  /** The page a download was asked for before its view was there. */
  wanted?: string;
} = {};

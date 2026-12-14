export type ShortcutActionId =
  | 'togglePlay'
  | 'seekBackward'
  | 'seekForward'
  | 'restartVideo'
  | 'toggleFullscreen'
  | 'togglePip'
  | 'toggleCaptions'
  | 'speedDown'
  | 'speedUp'
  | 'resetSpeed'
  | 'focusSearch';

export type ShortcutCategory = 'playback' | 'player' | 'speed' | 'navigation';

export interface ShortcutDefinition {
  id: ShortcutActionId;
  label: string;
  description: string;
  category: ShortcutCategory;
  defaultKeys: string[];
  requiresActiveVideo: boolean;
}

export interface ShortcutBinding {
  id: ShortcutActionId;
  keys: string[];
  enabled: boolean;
}

export type ShortcutMap = Record<ShortcutActionId, ShortcutBinding>;

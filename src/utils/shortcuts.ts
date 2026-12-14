import { saveSyncedPref } from '../services/sharedDbSync';
import type {
  ShortcutActionId,
  ShortcutBinding,
  ShortcutCategory,
  ShortcutDefinition,
  ShortcutMap,
} from '../types/shortcuts';

export const SHORTCUTS_STORAGE_KEY = 'lvp:keyboard-shortcuts';

export const SHORTCUT_CATEGORY_LABELS: Record<ShortcutCategory, string> = {
  playback: 'Playback',
  player: 'Player & View',
  speed: 'Playback Speed',
  navigation: 'Navigation',
};

export const SHORTCUT_CATEGORY_ORDER: ShortcutCategory[] = [
  'playback',
  'player',
  'speed',
  'navigation',
];

export const SHORTCUT_DEFINITIONS: ShortcutDefinition[] = [
  {
    id: 'togglePlay',
    label: 'Play / Pause',
    description: 'Toggle video playback or resume on the resume prompt.',
    category: 'playback',
    defaultKeys: ['Space'],
    requiresActiveVideo: true,
  },
  {
    id: 'seekBackward',
    label: 'Seek backward',
    description: 'Jump backward by the configured seek step.',
    category: 'playback',
    defaultKeys: ['ArrowLeft', 'Q', 'A'],
    requiresActiveVideo: true,
  },
  {
    id: 'seekForward',
    label: 'Seek forward',
    description: 'Jump forward by the configured seek step.',
    category: 'playback',
    defaultKeys: ['ArrowRight', 'W', 'Z'],
    requiresActiveVideo: true,
  },
  {
    id: 'restartVideo',
    label: 'Restart video',
    description: 'Jump back to the beginning (0:00) of the current video.',
    category: 'playback',
    defaultKeys: ['0'],
    requiresActiveVideo: true,
  },
  {
    id: 'toggleFullscreen',
    label: 'Toggle fullscreen',
    description: 'Enter or exit fullscreen mode for the active player.',
    category: 'player',
    defaultKeys: ['F'],
    requiresActiveVideo: true,
  },
  {
    id: 'togglePip',
    label: 'Toggle mini-player (PiP)',
    description: 'Pin or unpin the floating mini-player.',
    category: 'player',
    defaultKeys: ['P'],
    requiresActiveVideo: true,
  },
  {
    id: 'toggleCaptions',
    label: 'Toggle Subtitles (Việt Sub)',
    description: 'Show or hide Vietnamese subtitles on the active player.',
    category: 'player',
    defaultKeys: ['C'],
    requiresActiveVideo: true,
  },
  {
    id: 'speedDown',
    label: 'Decrease speed',
    description: 'Slow down global playback speed by 0.25x.',
    category: 'speed',
    defaultKeys: ['['],
    requiresActiveVideo: true,
  },
  {
    id: 'speedUp',
    label: 'Increase speed',
    description: 'Speed up global playback speed by 0.25x.',
    category: 'speed',
    defaultKeys: [']'],
    requiresActiveVideo: true,
  },
  {
    id: 'resetSpeed',
    label: 'Reset speed to 1.00x',
    description: 'Restore normal 1.00x playback speed.',
    category: 'speed',
    defaultKeys: ['\\'],
    requiresActiveVideo: true,
  },
  {
    id: 'focusSearch',
    label: 'Focus search bar',
    description: 'Jump cursor to the library search input.',
    category: 'navigation',
    defaultKeys: ['/'],
    requiresActiveVideo: false,
  },
];

const DEFINITION_MAP = new Map<ShortcutActionId, ShortcutDefinition>(
  SHORTCUT_DEFINITIONS.map((def) => [def.id, def]),
);

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'CapsLock', 'NumLock', 'ScrollLock']);
const RESERVED_COMBOS = new Set(['Escape', 'Tab']);

const NAMED_KEYS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Enter',
  'Backspace',
  'Delete',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Insert',
  'Escape',
  'Tab',
]);

export function createDefaultShortcuts(): ShortcutMap {
  const map = {} as ShortcutMap;
  for (const def of SHORTCUT_DEFINITIONS) {
    map[def.id] = {
      id: def.id,
      keys: [...def.defaultKeys],
      enabled: true,
    };
  }
  return map;
}

export function loadShortcuts(): ShortcutMap {
  const defaults = createDefaultShortcuts();
  try {
    const raw = localStorage.getItem(SHORTCUTS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<Record<ShortcutActionId, Partial<ShortcutBinding>>>;
    if (!parsed || typeof parsed !== 'object') return defaults;

    for (const def of SHORTCUT_DEFINITIONS) {
      const saved = parsed[def.id];
      if (!saved || typeof saved !== 'object') continue;
      const keys = Array.isArray(saved.keys)
        ? saved.keys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
        : def.defaultKeys;
      defaults[def.id] = {
        id: def.id,
        keys: Array.from(new Set(keys)),
        enabled: typeof saved.enabled === 'boolean' ? saved.enabled : true,
      };
    }
  } catch {
    // Ignore malformed localStorage data and fall back to defaults.
  }
  return defaults;
}

export function saveShortcuts(shortcuts: ShortcutMap): void {
  saveSyncedPref(SHORTCUTS_STORAGE_KEY, JSON.stringify(shortcuts));
}

export function getShortcutDefinition(id: ShortcutActionId): ShortcutDefinition {
  const def = DEFINITION_MAP.get(id);
  if (!def) {
    throw new Error(`Unknown shortcut action: ${id}`);
  }
  return def;
}

export function isReservedShortcutKey(combo: string): boolean {
  return RESERVED_COMBOS.has(combo);
}

/**
 * Converts a browser KeyboardEvent into a canonical shortcut string
 * (e.g. "Space", "ArrowLeft", "F", "Ctrl+Shift+K"), or null for bare modifiers.
 */
export function eventToShortcutCombo(e: KeyboardEvent): string | null {
  if (MODIFIER_KEYS.has(e.key)) {
    return null;
  }

  let mainKey: string | null = null;

  if (e.code === 'Space' || e.key === ' ') {
    mainKey = 'Space';
  } else if (NAMED_KEYS.has(e.key) || /^F([1-9]|1[0-2])$/.test(e.key)) {
    mainKey = e.key;
  } else if (e.altKey) {
    // On macOS, Option+Key produces special characters (e.g. Option+P -> π).
    const letterMatch = /^Key([A-Z])$/.exec(e.code);
    const digitMatch = /^Digit([0-9])$/.exec(e.code);
    if (letterMatch) {
      mainKey = letterMatch[1];
    } else if (digitMatch) {
      mainKey = digitMatch[1];
    }
  }

  if (!mainKey) {
    if (e.key.length === 1) {
      mainKey = /^[a-z]$/i.test(e.key) ? e.key.toUpperCase() : e.key;
    } else {
      mainKey = e.key;
    }
  }

  const modifiers: string[] = [];
  if (e.ctrlKey) modifiers.push('Ctrl');
  if (e.altKey) modifiers.push('Alt');
  if (e.shiftKey) modifiers.push('Shift');
  if (e.metaKey) modifiers.push('Meta');

  return modifiers.length > 0 ? `${modifiers.join('+')}+${mainKey}` : mainKey;
}

const KEY_DISPLAY_MAP: Record<string, string> = {
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  Space: 'Space',
  Backspace: '⌫',
  Delete: 'Del',
  Enter: 'Enter',
  Escape: 'Esc',
  Ctrl: 'Ctrl',
  Shift: 'Shift',
  Alt: 'Alt',
  Meta: typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Win',
};

export function formatShortcutCombo(combo: string): string {
  return combo
    .split('+')
    .map((part) => KEY_DISPLAY_MAP[part] ?? part)
    .join(' + ');
}

export function getShortcutParts(combo: string): string[] {
  return combo.split('+').map((part) => KEY_DISPLAY_MAP[part] ?? part);
}

export function getPrimaryShortcutLabel(binding: ShortcutBinding | undefined): string | null {
  if (!binding || !binding.enabled || binding.keys.length === 0) return null;
  return formatShortcutCombo(binding.keys[0]);
}

export function isBindingModified(binding: ShortcutBinding, def: ShortcutDefinition): boolean {
  if (!binding.enabled) return true;
  if (binding.keys.length !== def.defaultKeys.length) return true;
  return binding.keys.some((key, index) => key !== def.defaultKeys[index]);
}

export function findShortcutConflict(
  shortcuts: ShortcutMap,
  combo: string,
  excludeActionId: ShortcutActionId,
): ShortcutDefinition | null {
  for (const def of SHORTCUT_DEFINITIONS) {
    if (def.id === excludeActionId) continue;
    if (shortcuts[def.id].keys.includes(combo)) {
      return def;
    }
  }
  return null;
}

export function findMatchingShortcutAction(
  shortcuts: ShortcutMap,
  combo: string,
  hasActiveVideo: boolean,
): ShortcutActionId | null {
  for (const def of SHORTCUT_DEFINITIONS) {
    const binding = shortcuts[def.id];
    if (!binding.enabled) continue;
    if (def.requiresActiveVideo && !hasActiveVideo) continue;
    if (binding.keys.includes(combo)) {
      return def.id;
    }
  }
  return null;
}

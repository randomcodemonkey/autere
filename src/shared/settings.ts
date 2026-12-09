/**
 * Settings schema contract, shared by the backend (which builds it) and the
 * frontend (which renders it). One definition — the two copies drifted before.
 */

/** How many sessions the navigation lists; one clamp for backend and UI. */
export const SESSION_TAB_LIMIT_MIN = 1;
export const SESSION_TAB_LIMIT_MAX = 40;
export const SESSION_TAB_LIMIT_DEFAULT = 8;

export interface SettingField {
  key: string;
  label: string;
  type: 'text' | 'password' | 'number' | 'toggle' | 'select' | 'list' | 'packages' | 'textarea' | 'perModel' | 'imageSizes' | 'folderIgnores' | 'mcpServers';
  min?: number;
  max?: number;
  placeholder?: string;
  options?: { value: string; label: string }[];
  /** Render 'select' as a typeahead: free text, with options as suggestions. */
  allowCustom?: boolean;
  description?: string;
  listPlaceholder?: string;
  listAddLabel?: string;
  /** One size select per option (type 'imageSizes'): { [modelId]: '1K'|'2K'|'4K' } */
  /** Renderer config for type 'perModel': one control per entry of enabledModels */
  perModel?: {
    control: 'select' | 'number';
    options?: { value: string; label: string }[];
    min?: number;
    max?: number;
  };
}

export interface SettingSection {
  id: string;
  label: string;
  fields: SettingField[];
}

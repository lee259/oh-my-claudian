import { EditorView } from '@codemirror/view';

import { editorSelectionEvents } from './chat/controllers/EditorSelectionEvents';

export { ClaudianView } from './chat/ClaudianView';
export { registerPluginCommands } from './registerPluginCommands';
export { ClaudianSettingTab } from './settings/ClaudianSettings';

export function createSelectionExtension() {
  return EditorView.updateListener.of(update => editorSelectionEvents.notify(update));
}

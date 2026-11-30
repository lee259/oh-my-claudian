import type { ProviderExecutionRequest } from '@/core/execution';
import type { AcpContentBlock } from '@/providers/acp';
import { appendBrowserContext } from '@/utils/browser';
import { appendCanvasContext } from '@/utils/canvas';
import { appendContextFiles, appendCurrentNote, appendCurrentNoteContent } from '@/utils/context';
import { appendEditorContext } from '@/utils/editor';

import { isKnownHermesNativeCommand } from '../commands/HermesNativeCommands';
import { parseHermesSkillTokens } from '../commands/HermesSkillTokens';

export function buildHermesPrompt(request: Pick<ProviderExecutionRequest, 'input' | 'context'>): AcpContentBlock[] {
  let text = request.input.filter(block => block.type === 'text').map(block => block.text).join('\n');
  const { native: explicitSkills, workspace: workspaceSkills } = parseHermesSkillTokens(text);
  if (explicitSkills.length) {
    text += `\n\nUse the skill_view tool to load these explicitly selected skills before proceeding: ${explicitSkills.join(', ')}. If a skill is unavailable, report that instead of guessing its instructions.`;
  }
  if (workspaceSkills.length) {
    const paths = workspaceSkills.map(name => `.agents/skills/${name}/SKILL.md`);
    text += `\n\nUse the read_file tool to load these explicitly selected workspace skills before proceeding: ${paths.join(', ')}. If a skill is unavailable, report that instead of guessing its instructions.`;
  }
  // Hermes only runs a slash command when the prompt is the bare command;
  // appended note/file context turns it into an ordinary model prompt.
  const isSlashCommand = isKnownHermesNativeCommand(text) && !request.input.some(block => block.type === 'image' && block.image.data);
  if (!isSlashCommand && request.context?.currentNote?.path) {
    const note = request.context.currentNote;
    text = note.content === undefined ? appendCurrentNote(text, note.path) : appendCurrentNoteContent(text, note.path, note.content);
  }
  if (!isSlashCommand && request.context?.editorSelection) {
    text = appendEditorContext(text, request.context.editorSelection);
  }
  if (!isSlashCommand && request.context?.browserSelection) {
    text = appendBrowserContext(text, request.context.browserSelection);
  }
  if (!isSlashCommand && request.context?.canvasSelection) {
    text = appendCanvasContext(text, request.context.canvasSelection);
  }
  if (!isSlashCommand && request.context?.contextFiles?.length) {
    text = appendContextFiles(text, [...request.context.contextFiles]);
  }
  if (!isSlashCommand && request.context?.externalContextPaths?.length) {
    text = appendContextFiles(text, [...request.context.externalContextPaths]);
  }
  const blocks: AcpContentBlock[] = [{ type: 'text', text }];
  for (const block of request.input) {
    if (block.type === 'image' && block.image.data) {
      blocks.push({ type: 'image', data: block.image.data, mimeType: block.image.mediaType });
    }
  }
  return blocks;
}

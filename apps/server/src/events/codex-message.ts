// Codex persists runtime context and agent mail as user-role messages. Match
// only control envelopes on their own lines, not quoted tags in a question.
const controls = [
  'subagent_notification', 'codex_delegation', 'agent_notification', 'agent_message',
  'collaboration_mode', 'collaboration_event', 'environment_context', 'user_instructions', 'user_context',
  'instructions', 'permissions instructions', 'system', 'system_message', 'system-reminder', 'system_instructions',
  'developer', 'developer_message', 'developer_instructions', 'tool', 'tool_result', 'tool_output', 'function_call_output',
  'turn_aborted', 'in-app-browser-context', 'ide_context', 'skill',
].join('|');
const block = String.raw`<(${controls})(?:\s[^<>]*)?>[\s\S]*?(?:<\/\1>|$)`;
const leading = new RegExp('^' + block, 'i');
const trailing = new RegExp('\n[ \\t]*' + block, 'gi');
const mailbox = /^Message Type:\s*(?:NEW_TASK|MESSAGE|FINAL_ANSWER)\s+Task name:\s*\S+\s+Sender:/i;
const assessment = /^The following is the Codex agent history whose request action you are assessing\./i;
const editor = /^(?:# Context from my IDE setup:[\s\S]*?)?## My request(?: for Codex)?:\s*/i;
const instructions = /^# AGENTS\.md instructions for [^\n<]*(?:\n\s*)?(?=<instructions>)/i;

/** Strip injected blocks before truncating the real request. Older rows can
 * already be truncated in the middle of a block, or flattened onto one line. */
export function codexUserText(value: unknown): string {
  if (typeof value !== 'string') return '';
  let text = value.trim();
  while (text.startsWith('<') || text.startsWith('#')) {
    const match = leading.exec(text) ?? instructions.exec(text) ?? editor.exec(text);
    if (!match) break;
    // A question may start with the literal name of an opening tag.
    if (match[1] && /[?？]$/.test(match[0]) && !match[0].includes('\n')) break;
    text = text.slice(match[0].length).trimStart();
  }
  if (text.includes('<')) text = text.replace(trailing, '\n').trim();
  if (assessment.test(text) || mailbox.test(text)) return '';
  return text;
}

/** Also accepts the rendered question from older stored event rows. */
export function isCodexInternalMessage(value: unknown): boolean {
  if (typeof value !== 'string' || !value.trim()) return false;
  return !codexUserText(value.replace(/^\s*提问[：:]\s*/, ''));
}

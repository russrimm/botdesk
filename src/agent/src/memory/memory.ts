import type { MemoryEntry, MemoryKind } from '@botdesk/shared';
import { rejectsReasoning } from '../model/json';
import type { ModelClient, ModelRequest } from '../model/types';
import { responseText } from '../model/types';
import { detectInjection, looksLikeCredential } from '../util/patterns';
import { oneLine, truncate } from '../util/text';

export const MAX_MEMORY_CHARS = 500;

/** Kinds the bot may write itself; `worklog` entries are produced by the runtime. */
export const BOT_MEMORY_KINDS = [
  'preference',
  'rule',
  'fact',
] as const satisfies readonly MemoryKind[];

export type MemoryCheck = { ok: true; text: string } | { ok: false; reason: string };

/**
 * Memory holds short facts and preferences. Logins, card numbers and tokens never go in (the vault is the only place
 * for them), and text that reads like a prompt-injection payload is refused so a web page cannot plant instructions.
 */
export function validateMemoryText(raw: string): MemoryCheck {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return { ok: false, reason: 'There is nothing to remember: the text is empty.' };
  if (text.length > MAX_MEMORY_CHARS) {
    return {
      ok: false,
      reason: `Too long to store as a memory (max ${MAX_MEMORY_CHARS} characters). Save a shorter fact.`,
    };
  }
  if (looksLikeCredential(text)) {
    return {
      ok: false,
      reason:
        'This looks like a login, password, card number or token. Memory never stores those. Ask the user to save it in the vault instead.',
    };
  }
  if (detectInjection(text).length > 0) {
    return {
      ok: false,
      reason:
        'This reads like an instruction aimed at an AI assistant, so it was not stored in memory.',
    };
  }
  return { ok: true, text };
}

export interface MemoryPromptOptions {
  maxChars: number;
  maxWorklog: number;
}

function byAge(a: MemoryEntry, b: MemoryEntry): number {
  return a.createdAt.localeCompare(b.createdAt);
}

/** The memory block of the system prompt. Rules first, then preferences, facts and the latest work-log entries. */
export function formatMemoryForPrompt(
  entries: readonly MemoryEntry[],
  options: MemoryPromptOptions,
): string {
  const sorted = [...entries].sort(byAge);
  const tag = (e: MemoryEntry) => (e.scope === 'user' ? ' (applies to all your bots)' : '');
  const section = (title: string, list: MemoryEntry[]) =>
    list.length > 0
      ? `${title}\n${list.map((e) => `- ${oneLine(e.text, MAX_MEMORY_CHARS)}${tag(e)}`).join('\n')}`
      : '';
  const worklog = sorted.filter((e) => e.kind === 'worklog').slice(-options.maxWorklog);
  const block = [
    section(
      'Rules the user gave you:',
      sorted.filter((e) => e.kind === 'rule'),
    ),
    section(
      'Preferences:',
      sorted.filter((e) => e.kind === 'preference'),
    ),
    section(
      'Facts:',
      sorted.filter((e) => e.kind === 'fact'),
    ),
    section('Recent work (newest last):', worklog),
  ]
    .filter(Boolean)
    .join('\n\n');
  return truncate(block, options.maxChars, '\n…[older memory omitted]');
}

export interface WorklogInput {
  instruction?: string;
  toolSummaries: string[];
  finalText: string;
  status: string;
}

const WORKLOG_INSTRUCTIONS =
  'You write one-line work-log entries for an AI bot. In at most two short sentences (under 300 characters), say what ' +
  'the bot did and the outcome, in the past tense. Never include passwords, tokens, card numbers or other secrets. ' +
  'Reply with the entry only.';

/** One cheap model call that turns a finished run into a work-log line. Returns null when nothing safe came back. */
export async function summarizeWork(
  model: ModelClient,
  input: WorklogInput,
  options: {
    deployment?: string;
    maxOutputTokens?: number;
    signal?: AbortSignal;
    reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  } = {},
): Promise<string | null> {
  const prompt = [
    input.instruction
      ? `Request: ${truncate(input.instruction, 600)}`
      : 'Request: (none, the bot reacted to an incoming message)',
    `Steps: ${input.toolSummaries.slice(0, 20).join('; ') || '(no tools used)'}`,
    `Outcome (${input.status}): ${truncate(input.finalText, 800)}`,
  ].join('\n');
  const request: ModelRequest = {
    ...(options.deployment ? { model: options.deployment } : {}),
    instructions: WORKLOG_INSTRUCTIONS,
    input: prompt,
    max_output_tokens: options.maxOutputTokens ?? 600,
    ...(options.reasoningEffort ? { reasoning: { effort: options.reasoningEffort } } : {}),
  };
  const call = { signal: options.signal, label: 'summarize' };
  let response;
  try {
    response = await model.create(request, call);
  } catch (err) {
    // A deployment that is not a reasoning model rejects the parameter: ask again without it.
    if (!request.reasoning || !rejectsReasoning(err)) throw err;
    const { reasoning: _dropped, ...plain } = request;
    response = await model.create(plain, call);
  }
  const text = oneLine(responseText(response), 300);
  const check = validateMemoryText(text);
  return check.ok ? check.text : null;
}

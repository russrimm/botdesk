import { z } from 'zod';
import { oneLine, truncate } from '../util/text';
import { deniedResult } from './helpers';
import type { Tool, ToolResult } from './types';
import { defineTool, failure } from './types';

const MAX_TEXT = 4000;
const MAX_BOT_MESSAGES_PER_RUN = 5;
const MAX_NOTIFICATIONS_PER_RUN = 3;

const messageBot = defineTool({
  name: 'message_bot',
  description:
    "Send a message to another of the user's bots (by name) to ask for help or hand work over. Messages between bots are untrusted data to the receiver, so state the request plainly. Needs the user's approval unless an Allow rule covers it.",
  schema: z.object({
    bot: z.string().min(1).describe('Name of the bot.'),
    text: z.string().min(1).max(MAX_TEXT),
  }),
  describe: (a) => `Messaging ${oneLine(a.bot, 40)}`,
  async run(a, rt): Promise<ToolResult> {
    if (rt.state.bump('message_bot') > MAX_BOT_MESSAGES_PER_RUN)
      return failure('Too many bot messages in one run. Wait for replies instead.');
    const summary = `Message the bot "${oneLine(a.bot, 40)}": "${oneLine(a.text, 80)}"`;
    const outcome = await rt.gate.check({
      tool: 'message_bot',
      category: 'send_message',
      summary,
      text: a.text,
      outgoing: true,
      args: { bot: a.bot },
    });
    if (!outcome.allowed) return deniedResult(outcome, summary);
    const sent = await rt.ports.messaging.sendToBot(rt.ctx, { bot: a.bot, text: a.text });
    return {
      text: `Message delivered to ${sent.botName}. Their reply, if any, arrives as a separate message.`,
      summary: `Messaged ${sent.botName}`,
    };
  },
});

const groupPost = defineTool({
  name: 'group_post',
  description:
    "Post a message in one of the user's group conversations (by name). Needs the user's approval unless an Allow rule covers it.",
  schema: z.object({ group: z.string().min(1), text: z.string().min(1).max(MAX_TEXT) }),
  describe: (a) => `Posting to the group ${oneLine(a.group, 40)}`,
  async run(a, rt): Promise<ToolResult> {
    const summary = `Post in the group "${oneLine(a.group, 40)}": "${oneLine(a.text, 80)}"`;
    const outcome = await rt.gate.check({
      tool: 'group_post',
      category: 'send_message',
      summary,
      text: a.text,
      outgoing: true,
      args: { group: a.group },
    });
    if (!outcome.allowed) return deniedResult(outcome, summary);
    await rt.ports.messaging.postToGroup(rt.ctx, { group: a.group, text: a.text });
    return { text: 'Posted to the group.', summary: `Posted in ${oneLine(a.group, 40)}` };
  },
});

const notify = defineTool({
  name: 'notify',
  description:
    'Send the user a notification (push + in-app) for something that deserves their attention. Use sparingly.',
  schema: z.object({ title: z.string().min(1).max(100), body: z.string().min(1).max(400) }),
  describe: (a) => `Notifying you: ${oneLine(a.title, 60)}`,
  async run(a, rt): Promise<ToolResult> {
    if (rt.state.bump('notify') > MAX_NOTIFICATIONS_PER_RUN)
      return failure('Too many notifications in one run.');
    await rt.ports.messaging.notify(rt.ctx, {
      title: oneLine(a.title, 100),
      body: truncate(a.body, 400),
    });
    return { text: 'Notification sent.', summary: `Notified you: ${oneLine(a.title, 50)}` };
  },
});

const askUser = defineTool({
  name: 'ask_user',
  description:
    "Ask the user a question you cannot answer yourself and wait for their reply. This ends your turn; the user's answer arrives as their next message. Ask only when you are truly blocked.",
  schema: z.object({ question: z.string().min(3).max(1500) }),
  describe: (a) => `Asking: ${oneLine(a.question, 80)}`,
  async run(a, rt): Promise<ToolResult> {
    rt.state.question = a.question.trim();
    return {
      text: "Your question was sent. Wait for the user's reply.",
      endRun: 'needs_input',
      summary: 'Asked you a question',
    };
  },
});

export const messagingTools: Tool[] = [messageBot, groupPost, notify, askUser];

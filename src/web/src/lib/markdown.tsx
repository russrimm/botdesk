import { Fragment, useMemo, type ReactNode } from 'react';

/** Markdown-lite: paragraphs, headings, lists, quotes, fenced code, links, bold, italic, strike, inline code. No raw HTML. */
export type Inline =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'strong' | 'em' | 'del'; c: Inline[] }
  | { t: 'link'; href: string; c: Inline[] }
  | { t: 'br' };

export type Block =
  | { t: 'p'; c: Inline[] }
  | { t: 'h'; level: 1 | 2 | 3 | 4; c: Inline[] }
  | { t: 'ul'; items: Inline[][] }
  | { t: 'ol'; start: number; items: Inline[][] }
  | { t: 'code'; lang?: string; v: string }
  | { t: 'quote'; c: Block[] }
  | { t: 'hr' };

const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/** Returns the URL when it is an absolute http(s)/mailto link, otherwise null. */
export function safeHref(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    return SAFE_PROTOCOLS.has(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

const INLINE_SOURCE = [
  '`([^`\\n]+)`', // 1 code
  '\\[([^\\]\\n]+)\\]\\(((?:[^()\\s]|\\([^()\\s]*\\))+)\\)', // 2 text, 3 href (one level of parentheses allowed)
  'https?:\\/\\/[^\\s<>]+', // autolink
  '\\*\\*(?=\\S)([\\s\\S]*?\\S)\\*\\*', // 4 strong
  '__(?=\\S)([\\s\\S]*?\\S)__', // 5 strong
  '~~(?=\\S)([\\s\\S]*?\\S)~~', // 6 del
  '\\*([^\\s*](?:[^*\\n]*[^\\s*])?)\\*', // 7 em
  '(?<![A-Za-z0-9_])_([^\\s_](?:[^_\\n]*[^\\s_])?)_(?![A-Za-z0-9_])', // 8 em
].join('|');

const TRAILING_PUNCTUATION = /[.,;:!?'")\]]+$/;

export function parseInline(src: string): Inline[] {
  const out: Inline[] = [];
  const pushText = (text: string): void => {
    if (!text) return;
    const parts = text.split('\n');
    parts.forEach((part, i) => {
      if (i > 0) out.push({ t: 'br' });
      if (part) out.push({ t: 'text', v: part });
    });
  };
  // A fresh regex per call: nested calls (bold inside italic...) must not share `lastIndex`.
  const re = new RegExp(INLINE_SOURCE, 'g');
  let last = 0;
  for (let m = re.exec(src); m !== null; m = re.exec(src)) {
    const start = m.index;
    let end = start + m[0].length;
    pushText(src.slice(last, start));
    if (m[1] !== undefined) {
      out.push({ t: 'code', v: m[1] });
    } else if (m[2] !== undefined && m[3] !== undefined) {
      const href = safeHref(m[3]);
      if (href) out.push({ t: 'link', href, c: parseInline(m[2]) });
      else pushText(m[0]);
    } else if (m[4] !== undefined || m[5] !== undefined) {
      out.push({ t: 'strong', c: parseInline((m[4] ?? m[5]) as string) });
    } else if (m[6] !== undefined) {
      out.push({ t: 'del', c: parseInline(m[6]) });
    } else if (m[7] !== undefined || m[8] !== undefined) {
      out.push({ t: 'em', c: parseInline((m[7] ?? m[8]) as string) });
    } else {
      // Bare URL: keep trailing punctuation outside the link.
      const trimmed = m[0].replace(TRAILING_PUNCTUATION, '');
      end = start + trimmed.length;
      re.lastIndex = end;
      const href = safeHref(trimmed);
      if (href) out.push({ t: 'link', href, c: [{ t: 'text', v: trimmed }] });
      else pushText(trimmed);
    }
    last = end;
  }
  pushText(src.slice(last));
  return out;
}

const BULLET = /^\s*[-*•]\s+(.*)$/;
const ORDERED = /^\s*(\d{1,9})[.)]\s+(.*)$/;
const FENCE = /^\s*```\s*([\w+-]*)\s*$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^\s*>\s?(.*)$/;

const startsBlock = (line: string): boolean =>
  FENCE.test(line) || HEADING.test(line) || BULLET.test(line) || ORDERED.test(line) || QUOTE.test(line) || RULE.test(line);

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !FENCE.test(lines[i] ?? '')) {
        body.push(lines[i] ?? '');
        i += 1;
      }
      i += 1;
      blocks.push({ t: 'code', lang: fence[1] || undefined, v: body.join('\n') });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ t: 'h', level: Math.min(4, (heading[1] as string).length) as 1 | 2 | 3 | 4, c: parseInline(heading[2] as string) });
      i += 1;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ t: 'hr' });
      i += 1;
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] ?? '')) {
        body.push((QUOTE.exec(lines[i] ?? '') as RegExpExecArray)[1] as string);
        i += 1;
      }
      blocks.push({ t: 'quote', c: parseMarkdown(body.join('\n')) });
      continue;
    }
    if (BULLET.test(line)) {
      const items: Inline[][] = [];
      while (i < lines.length && BULLET.test(lines[i] ?? '')) {
        items.push(parseInline((BULLET.exec(lines[i] ?? '') as RegExpExecArray)[1] as string));
        i += 1;
      }
      blocks.push({ t: 'ul', items });
      continue;
    }
    if (ORDERED.test(line)) {
      const first = ORDERED.exec(line) as RegExpExecArray;
      const items: Inline[][] = [];
      while (i < lines.length && ORDERED.test(lines[i] ?? '')) {
        items.push(parseInline((ORDERED.exec(lines[i] ?? '') as RegExpExecArray)[2] as string));
        i += 1;
      }
      blocks.push({ t: 'ol', start: Number(first[1]), items });
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && (lines[i] ?? '').trim() && (para.length === 0 || !startsBlock(lines[i] ?? ''))) {
      para.push((lines[i] ?? '').trim());
      i += 1;
    }
    blocks.push({ t: 'p', c: parseInline(para.join('\n')) });
  }
  return blocks;
}

function renderInline(nodes: Inline[]): ReactNode {
  return nodes.map((node, i) => {
    switch (node.t) {
      case 'text':
        return <Fragment key={i}>{node.v}</Fragment>;
      case 'br':
        return <br key={i} />;
      case 'code':
        return <code key={i}>{node.v}</code>;
      case 'strong':
        return <strong key={i}>{renderInline(node.c)}</strong>;
      case 'em':
        return <em key={i}>{renderInline(node.c)}</em>;
      case 'del':
        return <del key={i}>{renderInline(node.c)}</del>;
      case 'link':
        return (
          <a key={i} href={node.href} target="_blank" rel="noopener noreferrer">
            {renderInline(node.c)}
          </a>
        );
    }
  });
}

function renderBlocks(blocks: Block[]): ReactNode {
  return blocks.map((block, i) => {
    switch (block.t) {
      case 'p':
        return <p key={i}>{renderInline(block.c)}</p>;
      case 'h': {
        const Tag = `h${block.level + 2}` as 'h3' | 'h4' | 'h5' | 'h6';
        return <Tag key={i}>{renderInline(block.c)}</Tag>;
      }
      case 'ul':
        return (
          <ul key={i}>
            {block.items.map((item, j) => (
              <li key={j}>{renderInline(item)}</li>
            ))}
          </ul>
        );
      case 'ol':
        return (
          <ol key={i} start={block.start}>
            {block.items.map((item, j) => (
              <li key={j}>{renderInline(item)}</li>
            ))}
          </ol>
        );
      case 'code':
        return (
          <pre key={i} data-lang={block.lang}>
            <code>{block.v}</code>
          </pre>
        );
      case 'quote':
        return <blockquote key={i}>{renderBlocks(block.c)}</blockquote>;
      case 'hr':
        return <hr key={i} />;
    }
  });
}

export function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return <div className={className ? `md ${className}` : 'md'}>{renderBlocks(blocks)}</div>;
}

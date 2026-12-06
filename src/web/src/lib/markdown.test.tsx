// @vitest-environment jsdom
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Markdown, parseInline, parseMarkdown, safeHref } from './markdown';

describe('safeHref', () => {
  it('allows http, https and mailto only', () => {
    expect(safeHref('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(safeHref(' http://example.com ')).toBe('http://example.com/');
    expect(safeHref('mailto:a@example.com')).toBe('mailto:a@example.com');
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<b>x</b>', 'vbscript:x', 'file:///etc/passwd', '//evil.example', '/relative', 'example.com']) {
      expect(safeHref(bad)).toBeNull();
    }
  });
});

describe('parseInline', () => {
  it('handles nested emphasis without looping or leaking markers', () => {
    expect(parseInline('**bold *and italic* text**')).toEqual([
      { t: 'strong', c: [{ t: 'text', v: 'bold ' }, { t: 'em', c: [{ t: 'text', v: 'and italic' }] }, { t: 'text', v: ' text' }] },
    ]);
    expect(parseInline('*italic with **bold** inside*')).toContainEqual({ t: 'strong', c: [{ t: 'text', v: 'bold' }] });
  });

  it('keeps inline code literal', () => {
    expect(parseInline('run `npm **test**` now')).toEqual([
      { t: 'text', v: 'run ' },
      { t: 'code', v: 'npm **test**' },
      { t: 'text', v: ' now' },
    ]);
  });

  it('does not treat snake_case words or lone asterisks as emphasis', () => {
    expect(parseInline('use snake_case_names and 2 * 3 * 4')).toEqual([{ t: 'text', v: 'use snake_case_names and 2 * 3 * 4' }]);
  });

  it('links safe URLs, drops unsafe ones to plain text, and trims bare-URL punctuation', () => {
    expect(parseInline('[docs](https://example.com/docs)')).toEqual([{ t: 'link', href: 'https://example.com/docs', c: [{ t: 'text', v: 'docs' }] }]);
    expect(parseInline('[click](javascript:alert(1))')).toEqual([{ t: 'text', v: '[click](javascript:alert(1))' }]);
    expect(parseInline('[wiki](https://en.wikipedia.org/wiki/Foo_(bar)) ok')).toEqual([
      { t: 'link', href: 'https://en.wikipedia.org/wiki/Foo_(bar)', c: [{ t: 'text', v: 'wiki' }] },
      { t: 'text', v: ' ok' },
    ]);
    expect(parseInline('See https://example.com/x, then stop.')).toEqual([
      { t: 'text', v: 'See ' },
      { t: 'link', href: 'https://example.com/x', c: [{ t: 'text', v: 'https://example.com/x' }] },
      { t: 'text', v: ', then stop.' },
    ]);
  });

  it('turns single newlines into line breaks', () => {
    expect(parseInline('a\nb')).toEqual([{ t: 'text', v: 'a' }, { t: 'br' }, { t: 'text', v: 'b' }]);
  });
});

describe('parseMarkdown', () => {
  it('splits paragraphs on blank lines and keeps soft breaks inside them', () => {
    const blocks = parseMarkdown('one\ntwo\n\nthree');
    expect(blocks.map((b) => b.t)).toEqual(['p', 'p']);
  });

  it('parses bullet and ordered lists (keeping the start number)', () => {
    expect(parseMarkdown('- a\n- b\n* c')[0]).toMatchObject({ t: 'ul', items: [expect.anything(), expect.anything(), expect.anything()] });
    expect(parseMarkdown('3. x\n4. y')[0]).toMatchObject({ t: 'ol', start: 3 });
  });

  it('keeps fenced code verbatim, including HTML and markdown markers', () => {
    const [block] = parseMarkdown('```ts\nconst a = "<script>alert(1)</script>"; // **not bold**\n```');
    expect(block).toEqual({ t: 'code', lang: 'ts', v: 'const a = "<script>alert(1)</script>"; // **not bold**' });
  });

  it('handles an unterminated fence and CRLF input', () => {
    expect(parseMarkdown('```\nopen').map((b) => b.t)).toEqual(['code']);
    expect(parseMarkdown('a\r\n\r\nb').map((b) => b.t)).toEqual(['p', 'p']);
  });

  it('parses headings, quotes and rules', () => {
    const blocks = parseMarkdown('# Title\n\n> quoted\n\n---');
    expect(blocks.map((b) => b.t)).toEqual(['h', 'quote', 'hr']);
  });
});

describe('<Markdown>', () => {
  it('renders structure with semantic elements', () => {
    const { container } = render(<Markdown text={'# Plan\n\nSome **bold** text with `code`.\n\n1. first\n2. second\n\n- apples\n- pears'} />);
    expect(container.querySelector('h3')?.textContent).toBe('Plan');
    expect(container.querySelector('strong')?.textContent).toBe('bold');
    expect(container.querySelector('p code')?.textContent).toBe('code');
    expect(container.querySelectorAll('ol li')).toHaveLength(2);
    expect(container.querySelectorAll('ul li')).toHaveLength(2);
  });

  it('never creates elements from raw HTML', () => {
    const { container } = render(<Markdown text={'<b>hi</b> <img src=x onerror="alert(1)"> <script>alert(1)</script>'} />);
    expect(container.querySelector('b, img, script')).toBeNull();
    expect(container.textContent).toContain('<b>hi</b>');
    expect(container.textContent).toContain('<script>alert(1)</script>');
  });

  it('opens links safely in a new tab and does not link javascript: URLs', () => {
    const { container } = render(<Markdown text={'[ok](https://example.com) and [bad](javascript:alert(1))'} />);
    const links = container.querySelectorAll('a');
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute('href')).toBe('https://example.com/');
    expect(links[0]?.getAttribute('target')).toBe('_blank');
    expect(links[0]?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(container.textContent).toContain('[bad](javascript:alert(1))');
  });
});

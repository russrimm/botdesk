import { describe, expect, it } from 'vitest';
import { extractMarkdown } from './extract';

const paragraph = (n: number): string =>
  `<p>Paragraph ${n}: Edge computing moves computation close to where data is produced. ` +
  `This reduces latency, saves bandwidth, and keeps sensitive data local. Teams that adopt it report faster ` +
  `feedback loops and simpler compliance reviews, although operations get harder to standardize across sites.</p>`;

const ARTICLE = `<!doctype html><html><head><title>Edge Computing Explained - Acme Research</title></head><body>
<header><nav><a href="/">Home</a> <a href="/research">Research</a> <a href="/about">About us</a></nav></header>
<main><article>
  <h1>Edge Computing Explained</h1>
  <p class="byline">By Dana Reed</p>
  ${[1, 2, 3, 4, 5].map(paragraph).join('\n')}
  <h2>Further reading</h2>
  <p>See the <a href="/research/article/2">second article</a> and the <a href="https://example.org/spec#intro">spec</a>.
     Ignore <a href="javascript:alert(1)">this</a>, <a href="#top">top</a> and <a href="mailto:team@example.com">email</a>.</p>
  <ul><li>Latency</li><li>Bandwidth</li></ul>
</article></main>
<aside class="ads">Buy our premium plan today!</aside>
<footer>Copyright 2026 Acme. All rights reserved. Privacy | Terms</footer>
</body></html>`;

describe('extractMarkdown: readable articles', () => {
  const result = extractMarkdown({ html: ARTICLE, url: 'http://acme.test:3000/research/article/1' });

  it('keeps the article and drops navigation, ads and footer chrome', () => {
    expect(result.title).toBe('Edge Computing Explained - Acme Research');
    expect(result.markdown).toContain('Paragraph 1: Edge computing moves computation');
    expect(result.markdown).toContain('Paragraph 5');
    expect(result.markdown).toContain('## Further reading');
    expect(result.markdown).toContain('- Latency');
    expect(result.markdown).not.toContain('About us');
    expect(result.markdown).not.toContain('Buy our premium plan');
    expect(result.markdown).not.toContain('All rights reserved');
    expect(result.truncated).toBe(false);
  });

  it('starts with the title as a heading', () => {
    expect(result.markdown.startsWith('# Edge Computing Explained')).toBe(true);
  });

  it('returns absolute http(s)/mailto links with their text, without junk', () => {
    expect(result.links).toEqual(
      expect.arrayContaining([
        { text: 'second article', href: 'http://acme.test:3000/research/article/2' },
        { text: 'spec', href: 'https://example.org/spec#intro' },
        { text: 'email', href: 'mailto:team@example.com' },
      ]),
    );
    expect(result.links.some((l) => l.href.startsWith('javascript:'))).toBe(false);
    expect(result.links.some((l) => l.text === 'top')).toBe(false);
    expect(result.links.some((l) => l.text === 'About us')).toBe(false);
    expect(result.markdown).toContain('[second article](http://acme.test:3000/research/article/2)');
    expect(result.markdown).not.toContain('javascript:');
  });
});

describe('extractMarkdown: selector scoping', () => {
  const html = `<html><head><title>Plans</title></head><body>
    <nav><a href="/x">Nav link</a></nav>
    <div id="plans"><h2>Plans</h2>
      <table>
        <thead><tr><th>Plan</th><th>Price</th><th>Features</th></tr></thead>
        <tbody>
          <tr><td>Basic</td><td>$10/mo</td><td><ul><li>1 user</li><li>Email support</li></ul></td></tr>
          <tr><td>Pro</td><td>$25/mo</td><td>10 users | priority</td></tr>
        </tbody>
      </table>
    </div>
    <footer>Footer text</footer></body></html>`;

  it('extracts only the selected element and renders tables as Markdown tables', () => {
    const r = extractMarkdown({ html, url: 'http://acme.test/research/plans', selector: '#plans' });
    expect(r.markdown).toContain('## Plans');
    expect(r.markdown).toContain('| Plan | Price | Features |');
    expect(r.markdown).toContain('| --- | --- | --- |');
    expect(r.markdown).toContain('| Basic | $10/mo | 1 user; Email support |');
    expect(r.markdown).toContain('| Pro | $25/mo | 10 users \\| priority |');
    expect(r.markdown).not.toContain('Nav link');
    expect(r.markdown).not.toContain('Footer text');
    expect(r.title).toBe('Plans');
  });

  it('reports a missing or invalid selector instead of falling back silently', () => {
    expect(extractMarkdown({ html, url: 'http://acme.test/', selector: '#nope' }).markdown).toContain('no element matches');
    expect(extractMarkdown({ html, url: 'http://acme.test/', selector: '###' }).markdown).toContain('no element matches');
  });
});

describe('extractMarkdown: fallback and safety', () => {
  it('falls back to the page body when no article is detected', () => {
    const r = extractMarkdown({
      html: '<html><head><title>Tiny</title></head><body><h1>Tiny</h1><p>Short page with a <a href="/next">next link</a>.</p></body></html>',
      url: 'https://acme.test/tiny',
    });
    expect(r.markdown).toContain('Short page with a [next link](https://acme.test/next).');
    expect(r.markdown.match(/# Tiny/g)).toHaveLength(1);
    expect(r.links).toEqual([{ text: 'next link', href: 'https://acme.test/next' }]);
  });

  it('prefers <main> over chrome when Readability finds nothing', () => {
    const r = extractMarkdown({
      html: `<html><body><nav>NAVCHROME</nav><main><h2>Index</h2><ul><li><a href="/a">Alpha report</a></li>
        <li><a href="/b">Beta report</a></li><li><a href="/c">Gamma report</a></li>
        <li><a href="/d">Delta report with a rather long descriptive title for the list</a></li>
        <li><a href="/e">Epsilon report with another long descriptive title for the list</a></li></ul></main></body></html>`,
      url: 'https://acme.test/research',
    });
    expect(r.markdown).toContain('Alpha report');
    expect(r.markdown).not.toContain('NAVCHROME');
    expect(r.links.map((l) => l.text)).toContain('Gamma report');
  });

  it('drops scripts, styles, hidden elements and data: images', () => {
    const r = extractMarkdown({
      html: `<html><body><main><h1>Visible</h1>
        <script>window.secret = 'SCRIPT_TEXT'</script><style>.x{color:red}</style>
        <div style="display:none">DISPLAY_NONE_TEXT</div><div hidden>HIDDEN_ATTR_TEXT</div>
        <p style="visibility: hidden">VISIBILITY_TEXT</p>
        <img src="data:image/png;base64,AAAA" alt="inline logo"><img src="/pic.png" alt="chart">
        <p>${'Some visible body text. '.repeat(20)}</p></main></body></html>`,
      url: 'https://acme.test/',
    });
    for (const hidden of ['SCRIPT_TEXT', 'color:red', 'DISPLAY_NONE_TEXT', 'HIDDEN_ATTR_TEXT', 'VISIBILITY_TEXT', 'base64']) {
      expect(r.markdown).not.toContain(hidden);
    }
    expect(r.markdown).toContain('![chart](https://acme.test/pic.png)');
    expect(r.markdown).toContain('[image: inline logo]');
  });

  it('never includes password field values', () => {
    const r = extractMarkdown({
      html: `<html><body><main><h1>Sign in</h1><form><label>Password <input type="password" value="CANARY-pw-1234"></label>
        <textarea>${'note '.repeat(60)}</textarea></form></main></body></html>`,
      url: 'https://acme.test/login',
    });
    expect(JSON.stringify(r)).not.toContain('CANARY-pw-1234');
  });

  it('does not execute page scripts or fetch resources', () => {
    const r = extractMarkdown({
      html: `<html><body><main><h1>Static</h1><p>${'text '.repeat(80)}</p>
        <script>document.body.innerHTML = 'REWRITTEN'</script><img src="http://127.0.0.1:9/never-fetched.png" alt="x"></main></body></html>`,
      url: 'https://acme.test/',
    });
    expect(r.markdown).not.toContain('REWRITTEN');
    expect(r.markdown).toContain('Static');
  });

  it('handles empty and malformed input', () => {
    expect(extractMarkdown({ html: '', url: 'https://acme.test/' })).toMatchObject({ markdown: '', links: [], truncated: false });
    expect(() => extractMarkdown({ html: '<div><p>unclosed', url: 'not a url' })).not.toThrow();
  });
});

describe('extractMarkdown: truncation', () => {
  it('truncates to maxChars, prefers a paragraph boundary, and flags it', () => {
    const r = extractMarkdown({ html: ARTICLE, url: 'http://acme.test/a', maxChars: 600 });
    expect(r.truncated).toBe(true);
    expect(r.markdown.length).toBeLessThanOrEqual(600);
    expect(r.markdown).toContain('Paragraph 1');
    expect(r.markdown).not.toContain('Paragraph 5');
  });

  it('reports truncated=false when everything fits', () => {
    const r = extractMarkdown({ html: ARTICLE, url: 'http://acme.test/a', maxChars: 100_000 });
    expect(r.truncated).toBe(false);
  });
});

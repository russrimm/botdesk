/** Research pages: index, plans table, changelog, long-form articles with chrome Readability should drop. */
import { ARTICLES, CHANGELOG, PLANS } from './content';
import { esc, shell } from './html';

function chrome(brand: string, title: string, main: string, opts: { aside?: boolean } = {}): string {
  return shell(
    `${title} - ${brand} Research`,
    `<header class="site-nav"><nav aria-label="Main">
<a href="/">Home</a><a href="/research">Research</a><a href="/research/plans">Plans</a><a href="/research/changelog">Changelog</a><a href="/login">Sign in</a>
</nav></header>
<div class="page">
${main}
${opts.aside ? `<aside class="newsletter"><strong>Subscribe to our newsletter</strong><p>Get one email a month. No spam, ever.</p></aside>` : ''}
</div>
<footer class="site-footer">Copyright 2026 ${esc(brand)} Research. All rights reserved. | Privacy | Terms | Contact us</footer>`,
  );
}

export function researchIndexPage(brand: string): string {
  return chrome(
    brand,
    'Research',
    `<main>
<h1>${esc(brand)} Research</h1>
<p>Notes from the engineering team on infrastructure, reliability, and pricing.</p>
<h2>Articles</h2>
<ul>
${ARTICLES.map((a) => `<li><a href="/research/article/${a.id}">${esc(a.title)}</a> <small>(${a.date})</small><br>${esc(a.summary)}</li>`).join('\n')}
</ul>
<h2>Reference</h2>
<ul>
<li><a href="/research/plans">Plans and pricing</a></li>
<li><a href="/research/changelog">Changelog</a></li>
</ul>
</main>`,
  );
}

export function plansPage(brand: string): string {
  return chrome(
    brand,
    'Plans and pricing',
    `<main>
<h1>${esc(brand)} plans and pricing</h1>
<p>Pick the plan that fits your team. All plans include a 14-day trial.</p>
<table id="plans">
<thead><tr><th>Plan</th><th>Price</th><th>Features</th></tr></thead>
<tbody>
${PLANS.map((p) => `<tr><td>${esc(p.name)}</td><td>${esc(p.price)}</td><td><ul>${p.features.map((f) => `<li>${esc(f)}</li>`).join('')}</ul></td></tr>`).join('\n')}
</tbody>
</table>
</main>`,
  );
}

export function changelogPage(brand: string): string {
  return chrome(
    brand,
    'Changelog',
    `<main>
<h1>${esc(brand)} changelog</h1>
${CHANGELOG.map(
  (e) => `<section class="entry">
<h2><time datetime="${e.date}">${e.date}</time> - ${esc(e.version)}</h2>
<ul>${e.changes.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>
</section>`,
).join('\n')}
</main>`,
  );
}

export function articlePage(brand: string, id: number): string | null {
  const article = ARTICLES.find((a) => a.id === id);
  if (!article) return null;
  const others = ARTICLES.filter((a) => a.id !== id);
  const body = article.sections
    .map((s, index) => {
      const paragraphs = s.paragraphs.map((p) => `<p>${esc(p)}</p>`).join('\n');
      const extra =
        index === article.sections.length - 1
          ? `<p>Related reading: ${others.map((o) => `<a href="/research/article/${o.id}">${esc(o.title)}</a>`).join(' and ')}. ` +
            `See also <a href="/research/plans">our plans</a> and the <a href="https://example.org/handbook">engineering handbook</a>.</p>`
          : '';
      return `<h2>${esc(s.heading)}</h2>\n${paragraphs}\n${extra}`;
    })
    .join('\n');
  return chrome(
    brand,
    article.title,
    `<main><article>
<h1>${esc(article.title)}</h1>
<p class="byline">By ${esc(article.byline)} on <time datetime="${article.date}">${article.date}</time></p>
${body}
</article></main>`,
    { aside: true },
  );
}

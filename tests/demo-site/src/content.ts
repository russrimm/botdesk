/** Static content for the research pages (readable articles, plans table, changelog). */
export interface Article {
  id: number;
  title: string;
  byline: string;
  date: string;
  summary: string;
  sections: { heading: string; paragraphs: string[] }[];
}

export const ARTICLES: Article[] = [
  {
    id: 1,
    title: 'How Acme Research benchmarks regional data centers',
    byline: 'Dana Reed',
    date: '2026-09-03',
    summary: 'A look at how we compare latency and cost across fourteen regions.',
    sections: [
      {
        heading: 'Why we measure',
        paragraphs: [
          'Every quarter our infrastructure team receives the same question from product managers: which region should a new customer be placed in? The honest answer used to be "whichever one the sales engineer likes", which is not a policy, it is a habit. We wanted a repeatable benchmark that a skeptical reader could rerun, so we wrote down what we cared about, what we could measure cheaply, and what we would ignore on purpose.',
          'Latency came first because users feel it directly, but cost and operational friction mattered just as much. A region that is fast on paper yet takes three weeks to get quota in is not really fast. We therefore scored each region on round-trip latency, sustained throughput, price per compute hour, and the number of support tickets it generated during the trial.',
        ],
      },
      {
        heading: 'Method',
        paragraphs: [
          'The harness runs from a fixed set of probe machines and exercises the same synthetic workload against every region: a small authenticated request, a medium report download, and a large export. Each scenario runs for ten minutes, three times a day, over two weeks, so weekday and weekend patterns both appear in the data. We keep the raw samples and publish the medians and the 95th percentiles.',
          'To keep ourselves honest we pre-registered the scoring weights before looking at any results. Latency counts for forty percent, cost for thirty, throughput for twenty, and operational friction for ten. When the numbers came in, two teams asked to change the weights. We declined, and we wrote down why, which turned out to be the most useful part of the exercise.',
        ],
      },
      {
        heading: 'Results',
        paragraphs: [
          'Across 14 regions the median round-trip latency dropped from 212 ms to 87 ms after we moved session state closer to users. The improvement was not uniform: regions with dense peering gained the most, while two remote regions improved by less than ten percent. Cost differences were smaller than we expected, usually within a band of fifteen percent once reserved capacity was included.',
          'Operational friction was the surprise. The two cheapest regions generated the most support tickets, mostly about quota and image availability. When we folded ticket volume into the score, the ranking changed in four places, and the final shortlist looked very different from the one the sales engineers had been using for years.',
        ],
      },
      {
        heading: 'What we would change',
        paragraphs: [
          'If we ran the benchmark again we would add a failure-injection scenario, because steady-state numbers say little about how a region behaves during a partial outage. We would also publish the harness itself so customers can point it at their own accounts. Until then, the full method is in our handbook and the raw samples are available on request.',
        ],
      },
    ],
  },
  {
    id: 2,
    title: 'A field guide to resilient deployments',
    byline: 'Marcus Webb',
    date: '2026-09-17',
    summary: 'Blue-green, canary, and rollback: what worked and what did not.',
    sections: [
      {
        heading: 'Start with the rollback',
        paragraphs: [
          'The best deployment strategy is the one you can undo in under a minute. We learned this the hard way during a release that looked perfect in staging and then quietly corrupted a cache in production. Rolling forward would have taken two hours; rolling back took forty seconds, but only because we had rehearsed it the week before and the rollback path was a first-class citizen of the pipeline.',
          'Since then we treat the rollback as the primary feature of every release. A change is not ready until the previous version can be restored by a single command, the database migration is backward compatible, and the person on call has seen the runbook at least once. These rules are boring, and boring is exactly what we want at three in the morning.',
        ],
      },
      {
        heading: 'Blue-green and canary releases',
        paragraphs: [
          'Blue-green deployments cut our failed-release rate to 1.4 percent by keeping two identical production stacks and switching traffic only after the idle stack passes health checks. The cost is double the steady-state capacity during the switch, which is why we only keep both stacks for the length of a release window and scale the old one down afterward.',
          'Canary releases complement the approach for services where a full second stack is too expensive. We send one percent of traffic to the new version, watch error rates and latency for fifteen minutes, and then widen to ten, fifty, and finally all traffic. Automated checks abort the rollout when the canary is meaningfully worse than the baseline, and a human is paged only when the automation itself is unsure.',
        ],
      },
      {
        heading: 'Practice the bad day',
        paragraphs: [
          'Resilience is a habit, not a feature. Once a quarter we run a game day where a facilitator breaks something on purpose and the on-call engineer works the problem with the same tools as always. The exercises find stale runbooks, missing dashboards, and permissions that nobody remembered to grant. Every finding becomes a ticket with an owner and a date.',
        ],
      },
    ],
  },
  {
    id: 3,
    title: 'What we learned from 18 months of incident reviews',
    byline: 'Priya Nair',
    date: '2026-10-08',
    summary: 'Patterns from eighty-one incident reviews and the habits that helped.',
    sections: [
      {
        heading: 'The shape of the data',
        paragraphs: [
          'Over eighteen months we wrote up eighty-one incident reviews using the same template: timeline, impact, contributing factors, and follow-up actions. We deliberately avoided the phrase root cause, because almost every incident had several causes that mattered, and the search for a single culprit tended to end the conversation before the interesting questions were asked.',
          'When we finally read all eighty-one reviews in one sitting, three patterns stood out. Most incidents began with a change that had been made recently, most were detected by customers before our own monitoring, and most of the follow-up actions that were never finished were the ones that required cooperation between two teams.',
        ],
      },
      {
        heading: 'Habits that helped',
        paragraphs: [
          'Mean time to recovery fell by 38 percent after we introduced three habits: a single incident commander who does not touch the keyboard, a shared timeline written while the incident is still in progress, and a rule that every alert must link to a runbook. None of these ideas is new, but applying them consistently turned out to matter more than any tool we purchased.',
          'The follow-up problem was harder. We now cap the number of open follow-up actions per team, review them in the same meeting as new incidents, and close an action only when the person who asked for it agrees that the risk is smaller. Completion rates rose from roughly half to nearly ninety percent within two quarters.',
        ],
      },
      {
        heading: 'What is next',
        paragraphs: [
          'We are now experimenting with lightweight reviews for near misses, because the cheapest incidents to learn from are the ones that did not hurt anyone. If you want to adopt any of this, start with the shared timeline. It costs nothing, it improves every incident, and it produces most of the review document as a side effect.',
        ],
      },
    ],
  },
];

export interface Plan {
  name: string;
  price: string;
  features: string[];
}

export const PLANS: Plan[] = [
  { name: 'Basic', price: '$10/mo', features: ['1 user', '5 projects', 'Email support'] },
  { name: 'Pro', price: '$25/mo', features: ['5 users', 'Unlimited projects', 'Priority support', 'Single sign-on'] },
  {
    name: 'Team',
    price: '$60/mo',
    features: ['25 users', 'Unlimited projects', 'Dedicated success manager', 'Audit logs', 'Single sign-on'],
  },
];

export interface ChangelogEntry {
  date: string;
  version: string;
  changes: string[];
}

export const CHANGELOG: ChangelogEntry[] = [
  { date: '2026-11-18', version: 'v2.4.0', changes: ['Added audit export for single sign-on events', 'Dashboard loads 30% faster'] },
  { date: '2026-10-29', version: 'v2.3.2', changes: ['Fixed duplicate report emails', 'Improved error messages on the sign-in page'] },
  { date: '2026-10-02', version: 'v2.3.0', changes: ['Introduced the Team plan', 'Added dark mode'] },
  { date: '2026-09-14', version: 'v2.2.5', changes: ['Security fixes for session handling'] },
  { date: '2026-08-21', version: 'v2.2.0', changes: ['New reporting engine', 'Deprecated the legacy export API'] },
];

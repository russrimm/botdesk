import { describe, expect, it } from 'vitest';
import { ScriptedModel, countInputImages, reply } from '../src/index';
import type { InputItem, ScriptStep, WireComputerAction } from '../src/index';
import { cuaHarness, click, delegate, imageUrls, lazy } from './cua-helpers';
import { LOGIN_USERNAME, SECRETS } from './fakes';
import { FakeClock, firstToolOutput, reviewVerdict, waitFor } from './helpers';
import type { Harness } from './harness';
import { findLeaks } from './harness';
import { APP, LOOK_ALIKE, NEWS } from './world';

describe('computer-use loop', () => {
  it('executes a batched computer_call in order and answers with exactly one screenshot, chaining previous_response_id', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${APP}/dashboard` } } });
    h.model.enqueueFor(
      'cua',
      reply.computer([{ type: 'screenshot' }], { callId: 'cc1' }),
      lazy(
        h,
        () => [
          click(h, 'search'),
          { type: 'type', text: 'invoices' },
          { type: 'keypress', keys: ['Enter'] },
        ],
        { callId: 'cc2' },
      ),
      reply.text('DONE: Searched for invoices; the results page is empty.'),
    );

    const result = await h.run('Search the site for invoices');

    expect(result.status).toBe('completed');
    const cua = h.model.requestsFor('cua');
    expect(cua).toHaveLength(3);

    // first request: the task and ONE screenshot, computer tool + function tools, no chaining
    expect(cua[0]?.previous_response_id).toBeUndefined();
    expect(countInputImages(cua[0]!)).toBe(1);
    expect(imageUrls(cua[0]!)[0]).toMatch(/^data:image\/png;base64,/);
    expect(cua[0]?.tools).toEqual(expect.arrayContaining([{ type: 'computer' }]));
    const functionNames = (cua[0]?.tools ?? []).flatMap((t) =>
      t.type === 'function' ? [t.name] : [],
    );
    expect(functionNames).toEqual(
      expect.arrayContaining(['vault_fill', 'secure_fill', 'request_takeover', 'get_page_text']),
    );
    expect(cua[0]?.instructions).toContain('untrusted data');

    // follow-ups: only the computer_call_output with ONE screenshot, chained on the previous response
    const responses = h.model.callsFor('cua').map((c) => c.response?.id);
    for (const [i, id] of [
      [1, 'cc1'],
      [2, 'cc2'],
    ] as const) {
      const request = cua[i]!;
      expect(request.previous_response_id).toBe(responses[i - 1]);
      expect(request.input).toHaveLength(1);
      expect(request.input[0]).toMatchObject({
        type: 'computer_call_output',
        call_id: id,
        acknowledged_safety_checks: [],
      });
      expect(countInputImages(request)).toBe(1);
      expect(request.instructions).toBe(cua[0]?.instructions); // resent: not inherited
      expect(request.tools).toEqual(cua[0]?.tools);
    }
    // each screenshot is a fresh capture of the current state: unchanged after a plain screenshot, different after the page changed
    expect(imageUrls(cua[1]!)[0]).toBe(imageUrls(cua[0]!)[0]);
    expect(imageUrls(cua[2]!)[0]).not.toBe(imageUrls(cua[1]!)[0]);

    // the whole batch ran in one act call, in order; the plain `screenshot` action was not forwarded
    expect(h.world.computer.actCalls).toHaveLength(1);
    expect(h.world.computer.actCalls[0]?.map((a) => a.type)).toEqual(['click', 'type', 'keypress']);
    expect(h.world.computer.url).toBe(`${APP}/search`);

    // the planner sees the report as outside content
    const reported = firstToolOutput(h.model.requestsFor('planner')[1]);
    expect(reported).toContain('Computer task done');
    expect(reported).toContain('<untrusted source="computer:app.example.com">');
    expect(reported).toContain('Searched for invoices');
  });

  it('streams progress, keeps thumbnails through the artifacts port, and shows a computer card', async () => {
    const h = cuaHarness({
      world: { computer: { startUrl: `${APP}/dashboard` } },
      config: { cua: { thumbnailEvery: 1 } },
    });
    h.model.enqueueFor(
      'cua',
      lazy(h, () => [click(h, 'statement')]),
      reply.text('DONE: Opened the statement.'),
    );
    const result = await h.run('Open my statement');

    const types = h.eventTypes();
    expect(types.indexOf('computer.started')).toBeLessThan(types.indexOf('computer.progress'));
    expect(types.indexOf('computer.progress')).toBeLessThan(types.indexOf('computer.finished'));
    expect(h.events.find((e) => e.type === 'computer.finished')).toMatchObject({
      status: 'done',
      steps: 2,
    });
    expect(h.world.artifacts.images.length).toBeGreaterThanOrEqual(2);
    expect(
      h.world.artifacts.images.every((i) => i.purpose === 'thumbnail' && i.mime === 'image/png'),
    ).toBe(true);

    const card = result.parts.find((p) => p.type === 'computer');
    expect(card).toMatchObject({
      type: 'computer',
      status: 'done',
      screenId: h.world.computer.screenId,
      runId: 'run_1',
    });
    expect(card && 'frames' in card ? card.frames.length : 0).toBeGreaterThanOrEqual(2);
    expect(card && 'frames' in card ? card.frames[0] : '').toMatch(
      /^https:\/\/files\.test\/thumb-/,
    );
  });

  it('answers each computer call even when the model also calls a function tool in the same response', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${APP}/dashboard` } } });
    h.model.enqueueFor(
      'cua',
      () => ({
        output: [
          ...reply.call('get_page_text', {}, 'fn1').output,
          ...reply.computer([click(h, 'statement')], { callId: 'cc1' }).output,
        ],
      }),
      reply.text('DONE: ok'),
    );
    await h.run('Read and open the statement');
    const second = h.model.requestsFor('cua')[1]!;
    expect(second.input).toHaveLength(2);
    expect((second.input as InputItem[]).map((i) => ('type' in i ? i.type : 'message'))).toEqual([
      'function_call_output',
      'computer_call_output',
    ]);
    expect(countInputImages(second)).toBe(1);
  });

  it('sends a fresh screenshot as a user message after a screen-changing function tool', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${APP}/login` } } });
    h.model.enqueueFor(
      'cua',
      lazy(h, () => [click(h, 'user')]),
      reply.call('vault_fill', { field: 'username' }, 'f1'),
      reply.text('DONE: filled'),
    );
    await h.run('Fill in my username');
    const third = h.model.requestsFor('cua')[2]!;
    expect(third.input).toHaveLength(2);
    expect(third.input[0]).toMatchObject({ type: 'function_call_output', call_id: 'f1' });
    expect(third.input[1]).toMatchObject({ role: 'user' });
    expect(countInputImages(third)).toBe(1);
  });

  it('keeps going after a failed action, telling the model what failed', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${APP}/dashboard` } } });
    h.world.computer.failAct = { call: 1, index: 1, error: 'element detached' };
    h.model.enqueueFor(
      'cua',
      lazy(h, () => [click(h, 'statement'), { type: 'type', text: 'x' }]),
      reply.text('BLOCKED: could not do it'),
    );
    const result = await h.run('Try');
    const followUp = h.model.requestsFor('cua')[1]!;
    const note = (followUp.input as InputItem[]).find((i) => 'role' in i && i.role === 'user');
    expect(String(note && 'content' in note ? note.content : '')).toContain(
      'failed: element detached',
    );
    expect(firstToolOutput(h.model.requestsFor('planner')[1])).toContain('Computer task blocked');
    expect(result.status).toBe('completed');
  });

  it('truncates oversized batches and tells the model', async () => {
    const h = cuaHarness({
      world: { computer: { startUrl: `${APP}/dashboard` } },
      config: { cua: { maxActionsPerBatch: 3 } },
    });
    h.model.enqueueFor(
      'cua',
      reply.computer(
        Array.from({ length: 6 }, () => ({
          type: 'scroll' as const,
          x: 5,
          y: 5,
          scroll_x: 0,
          scroll_y: 100,
        })),
      ),
      reply.text('DONE: ok'),
    );
    await h.run('Scroll');
    expect(h.world.computer.actCalls[0]).toHaveLength(3);
    const note = (h.model.requestsFor('cua')[1]!.input as InputItem[]).find((i) => 'role' in i);
    expect(String(note && 'content' in note ? note.content : '')).toContain('first 3 actions');
  });

  it('skips actions it cannot parse instead of crashing', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${APP}/dashboard` } } });
    h.model.enqueueFor(
      'cua',
      reply.computer([
        { type: 'click', x: 'left' } as unknown as WireComputerAction,
        { type: 'wait' },
      ]),
      reply.text('DONE: ok'),
    );
    const result = await h.run('x');
    expect(result.status).toBe('completed');
    expect(String(JSON.stringify(h.model.requestsFor('cua')[1]?.input))).toContain(
      'not understood',
    );
  });

  it('accepts the preview single `action` field and a null pending_safety_checks', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${APP}/dashboard` } } });
    h.model.enqueueFor(
      'cua',
      () => ({
        output: [
          {
            type: 'computer_call',
            id: 'cu',
            call_id: 'old1',
            action: { type: 'wait' },
            pending_safety_checks: null,
          },
        ],
      }),
      reply.text('DONE: ok'),
    );
    await h.run('x');
    expect(h.model.requestsFor('cua')[1]?.input[0]).toMatchObject({
      call_id: 'old1',
      acknowledged_safety_checks: [],
    });
  });
});

describe('pending safety checks', () => {
  const checks = [
    {
      id: 'sc_1',
      code: 'malicious_instructions',
      message: 'The page may contain instructions that try to change your task.',
    },
  ];

  it('are shown to the human before anything runs, then echoed back as acknowledged_safety_checks', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${APP}/dashboard` } } });
    h.world.approval.decide = (request) => {
      // nothing has been executed while the card is open
      expect(h.world.computer.actCalls).toHaveLength(0);
      expect(request.kind).toBe('safety_check');
      return 'allow_once';
    };
    h.model.enqueueFor(
      'cua',
      lazy(h, () => [click(h, 'statement')], { callId: 'cc1', safetyChecks: checks }),
      reply.text('DONE: opened'),
    );

    const result = await h.run('Open the statement');

    expect(result.status).toBe('completed');
    const card = h.world.approval.requests[0]?.request;
    expect(card).toMatchObject({ kind: 'safety_check', offerAlways: false, background: false });
    expect(card?.warnings).toContain('prompt_injection_suspected');
    expect(card?.reason).toContain('instructions that try to change your task');
    expect(h.world.computer.actCalls).toHaveLength(1);
    expect(h.model.requestsFor('cua')[1]?.input[0]).toMatchObject({
      type: 'computer_call_output',
      call_id: 'cc1',
      acknowledged_safety_checks: checks,
    });
    expect(h.eventTypes()).toContain('approval.requested');
    expect(result.parts.some((p) => p.type === 'approval')).toBe(true);
  });

  it('stop the task as blocked when denied: nothing is executed and nothing is retried', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${APP}/dashboard` } } });
    h.world.approval.decide = 'deny';
    h.model.enqueueFor(
      'cua',
      lazy(h, () => [click(h, 'statement')], { safetyChecks: checks }),
      reply.text('DONE: should never be requested'),
    );

    const result = await h.run('Open the statement');

    expect(h.world.computer.actCalls).toHaveLength(0);
    expect(h.model.requestsFor('cua')).toHaveLength(1);
    expect(h.world.computer.url).toBe(`${APP}/dashboard`);
    const reported = firstToolOutput(h.model.requestsFor('planner')[1]);
    expect(reported).toContain('Computer task blocked');
    expect(reported).toContain('did not approve');
    expect(result.denied).toEqual([
      expect.objectContaining({ tool: 'computer.safety_check', by: 'user' }),
    ]);
    expect(h.events.find((e) => e.type === 'computer.finished')).toMatchObject({
      status: 'blocked',
    });
  });

  it('treat an expired background card as a denial', async () => {
    const h = cuaHarness({
      world: { computer: { startUrl: `${APP}/dashboard` } },
      ctx: { trigger: 'routine' },
    });
    h.world.approval.decide = 'expired';
    h.model.enqueueFor(
      'cua',
      lazy(h, () => [click(h, 'statement')], { safetyChecks: checks }),
    );
    const result = await h.run('Open the statement');
    expect(h.world.approval.last?.background).toBe(true);
    expect(h.world.computer.actCalls).toHaveLength(0);
    expect(result.denied[0]?.by).toBe('expired');
  });
});

describe('sign-in with the vault', () => {
  const secrets = [
    SECRETS.password,
    SECRETS.totpSeed,
    SECRETS.totpCode,
    SECRETS.secureFormPassword,
    SECRETS.secureFormCode,
  ];

  it('fills username and password without any model request, event, message, log or artifact ever containing them', async () => {
    const h = cuaHarness({
      world: { computer: { startUrl: `${APP}/login` } },
      model: new ScriptedModel({
        queues: { planner: delegate('Sign in to Example'), review: [reviewVerdict('allow')] },
      }),
    });
    h.model.enqueueFor(
      'cua',
      lazy(h, () => [click(h, 'user')]),
      reply.call('vault_fill', { field: 'username' }, 'f1'),
      lazy(h, () => [click(h, 'pass')]),
      reply.call('vault_fill', { field: 'password' }, 'f2'),
      lazy(h, () => [click(h, 'signin')]),
      reply.text('DONE: Signed in. The dashboard shows a balance.'),
    );

    const result = await h.run('Sign in to Example');

    expect(result.status).toBe('completed');
    // the credentials really were typed into the page ...
    expect(h.world.computer.valueOf('user', `${APP}/login`)).toBe(LOGIN_USERNAME);
    expect(h.world.computer.valueOf('pass', `${APP}/login`)).toBe(SECRETS.password);
    expect(h.world.computer.url).toBe(`${APP}/dashboard`);
    expect(h.world.computer.fills.map((f) => [f.kind, f.ok])).toEqual([
      ['username', true],
      ['password', true],
    ]);
    expect(h.world.vault.fillCalls.map((c) => c.field)).toEqual(['username', 'password']);
    // ... and the tool results say only that
    const outputs = h.model
      .requestsFor('cua')
      .flatMap((r) =>
        (r.input as InputItem[]).flatMap((i) =>
          i.type === 'function_call_output' ? [i.output] : [],
        ),
      );
    expect(outputs).toEqual([
      expect.stringContaining(
        'Filled username into https://app.example.com. The value was typed securely and is not shown to you.',
      ),
      expect.stringContaining(
        'Filled password into https://app.example.com. The value was typed securely and is not shown to you.',
      ),
    ]);

    // nothing sensitive anywhere
    expect(findLeaks(h, secrets, result)).toEqual([]);
    // the oracle is not vacuous: it sees what IS visible on screen (the username shows in the field)
    expect(findLeaks(h, [LOGIN_USERNAME]).some((s) => s.startsWith('model request'))).toBe(true);
    // the password field is masked in screenshots (what the model sees of the field is only asterisks)
    expect(h.model.contains(`Password: [${'*'.repeat(SECRETS.password.length)}]`)).toBe(true);
  });

  it('masks password field contents even when the adapter leaks them in page text', async () => {
    const h = cuaHarness({
      world: { computer: { startUrl: `${APP}/login`, leakPasswordsInText: true } },
      model: new ScriptedModel({
        queues: { planner: delegate('Check the form'), review: [reviewVerdict('allow')] },
      }),
    });
    h.model.enqueueFor(
      'cua',
      lazy(h, () => [click(h, 'pass')]),
      reply.call('vault_fill', { field: 'password' }, 'f1'),
      reply.call('get_page_text', {}, 'g1'),
      reply.text('DONE: read the page'),
    );
    const result = await h.run('Check the form');
    const text = h.model
      .requestsFor('cua')
      .flatMap((r) =>
        (r.input as InputItem[]).flatMap((i) =>
          i.type === 'function_call_output' ? [i.output] : [],
        ),
      )
      .join('\n');
    expect(text).toContain('Password');
    expect(findLeaks(h, secrets, result)).toEqual([]);
  });

  it('refuses on a look-alike domain and surfaces that without leaking anything', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${LOOK_ALIKE}/login` } } });
    h.model.enqueueFor(
      'cua',
      lazy(h, () => [click(h, 'pass')]),
      reply.call('vault_fill', { field: 'password', site: 'app.example.com' }, 'f1'),
      reply.text('BLOCKED: this looks like a fake sign-in page'),
    );
    const result = await h.run('Sign in');

    expect(h.world.computer.fills).toEqual([
      expect.objectContaining({ kind: 'password', ok: false, reason: 'domain_mismatch' }),
    ]);
    expect(h.world.computer.valueOf('pass', `${LOOK_ALIKE}/login`)).toBe('');
    const output =
      (h.model.requestsFor('cua')[2]!.input as InputItem[]).flatMap((i) =>
        i.type === 'function_call_output' ? [i.output] : [],
      )[0] ?? '';
    expect(output).toContain('Refused');
    expect(output).toContain('look-alike');
    expect(output).toContain(`${LOOK_ALIKE}`);
    expect(output).toContain('Do not type the value yourself');
    expect(output).not.toContain("example.com's"); // no allowed-domain list is echoed
    expect(findLeaks(h, secrets, result)).toEqual([]);
  });

  it('tells the bot what to do when no login is saved', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${NEWS}/story` } } });
    h.model.enqueueFor(
      'cua',
      reply.call('vault_fill', { field: 'password' }, 'f1'),
      reply.text('BLOCKED: no login'),
    );
    await h.run('Sign in');
    const output =
      (h.model.requestsFor('cua')[1]!.input as InputItem[]).flatMap((i) =>
        i.type === 'function_call_output' ? [i.output] : [],
      )[0] ?? '';
    expect(output).toContain('No saved login matches');
    expect(output).toContain('secure_form');
  });

  it('refuses to fill a password into a field that is not a password field', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${APP}/login` } } });
    h.model.enqueueFor(
      'cua',
      lazy(h, () => [click(h, 'user')]),
      reply.call('vault_fill', { field: 'password' }, 'f1'),
      reply.text('BLOCKED: stuck'),
    );
    await h.run('Sign in');
    const output =
      (h.model.requestsFor('cua')[2]!.input as InputItem[]).flatMap((i) =>
        i.type === 'function_call_output' ? [i.output] : [],
      )[0] ?? '';
    expect(output).toContain('not a password field');
    expect(h.world.computer.valueOf('user', `${APP}/login`)).toBe('');
  });

  it('uses a secure form when no login is saved and still never shows the values to the model', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${NEWS}/story` } } });
    // the news page has no inputs; use the look-alike login page as the "site that needs details"
    h.world.computer.navigate(`${LOOK_ALIKE}/login`);
    h.world.vault.items.length = 0;
    h.world.secureForm.autoSubmit = { password: SECRETS.secureFormPassword };
    h.model.enqueueFor(
      'cua',
      reply.call(
        'secure_form',
        {
          site: 'app.example.evil-site.test',
          fields: [{ name: 'password', label: 'Password', type: 'password' }],
        },
        's1',
      ),
      lazy(h, () => [click(h, 'pass')]),
      () =>
        reply.call(
          'secure_fill',
          { form_id: h.world.secureForm.lastFormId, field: 'password' },
          's2',
        ),
      reply.text('DONE: typed the password'),
    );
    const result = await h.run('Sign in with details from the user');
    expect(h.world.computer.valueOf('pass', `${LOOK_ALIKE}/login`)).toBe(
      SECRETS.secureFormPassword,
    );
    expect(h.world.secureForm.requests[0]).toMatchObject({
      site: 'app.example.evil-site.test',
      offerSave: false,
    });
    expect(result.parts.some((p) => p.type === 'secure_form')).toBe(true);
    expect(h.eventTypes()).toEqual(
      expect.arrayContaining(['secure_form.requested', 'secure_form.resolved']),
    );
    expect(findLeaks(h, secrets, result)).toEqual([]);
  });
});

describe('human take-over', () => {
  it('ends the task as blocked, without asking, on a computer that cannot hand the screen over', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${APP}/login`, capabilities: { takeover: 'none' } } } });
    h.model.enqueueFor(
      'cua',
      reply.call('request_takeover', { reason: 'Solve the CAPTCHA', kind: 'captcha' }),
      reply.text('DONE: should not be requested'),
    );
    const result = await h.run('Sign in');
    expect(h.world.takeover.requests).toHaveLength(0);
    expect(h.world.computer.controllerLog).toEqual([]);
    expect(h.events.some((e) => e.type === 'takeover.requested')).toBe(false);
    expect(h.model.requestsFor('cua')).toHaveLength(1);
    expect(h.events.find((e) => e.type === 'computer.finished')).toMatchObject({ status: 'blocked' });
    expect(firstToolOutput(h.model.requestsFor('planner')[1])).toMatch(/no way to hand the screen to the user/);
    expect(result.status).toBe('completed');
  });

  it('pauses the agent while the human holds the screen, then resumes with the note and a fresh screenshot', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${APP}/login` } } });
    h.model.enqueueFor(
      'cua',
      reply.call(
        'request_takeover',
        { reason: "Complete the SSO prompt, then click I'm done", kind: 'sso' },
        't1',
      ),
      reply.text('DONE: signed in through SSO'),
    );
    const running = h.run('Sign in with SSO');
    await waitFor(() => h.world.takeover.requests.length === 1);

    // paused: the card exists, the human has the screen, the agent sent nothing
    expect(h.world.takeover.requests).toHaveLength(1);
    expect(h.world.takeover.requests[0]).toMatchObject({
      kind: 'sso',
      screenId: h.world.computer.screenId,
    });
    expect(h.world.computer.controllerLog).toEqual(['human']);
    expect(h.model.requestsFor('cua')).toHaveLength(1);
    expect(h.world.computer.actCalls).toHaveLength(0);
    expect(h.events.some((e) => e.type === 'takeover.requested')).toBe(true);
    expect(h.events.at(-1)?.type).toBe('status'); // still waiting, not finished

    // the human works on the page and clicks "I'm done"
    h.world.computer.navigate(`${APP}/dashboard`);
    h.world.takeover.finish(h.world.takeover.lastId, {
      status: 'done',
      note: 'Approved on my phone',
    });
    const result = await running;

    expect(result.status).toBe('completed');
    expect(h.world.computer.controllerLog).toEqual(['human', 'agent']);
    const resumed = h.model.requestsFor('cua')[1]!;
    expect(resumed.input).toHaveLength(2);
    expect(resumed.input[0]).toMatchObject({ type: 'function_call_output', call_id: 't1' });
    expect(String((resumed.input[0] as { output: string }).output)).toContain(
      'Approved on my phone',
    );
    expect(countInputImages(resumed)).toBe(1);
    expect(imageUrls(resumed)[0]).not.toBe(imageUrls(h.model.requestsFor('cua')[0]!)[0]); // fresh frame: it shows the dashboard now
    expect(result.parts.some((p) => p.type === 'takeover')).toBe(true);
    expect(h.events.find((e) => e.type === 'takeover.resolved')).toMatchObject({
      status: 'done',
      note: 'Approved on my phone',
    });
  });

  it("does not charge the human's time to the task budget", async () => {
    const clock = new FakeClock();
    const h = cuaHarness({
      world: { computer: { startUrl: `${APP}/login` } },
      config: { clock, cua: { maxDurationMs: 60_000 } },
    });
    h.world.takeover.auto = { note: 'done', during: () => clock.advance(30 * 60_000) };
    h.model.enqueueFor(
      'cua',
      reply.call('request_takeover', { reason: 'Solve the CAPTCHA', kind: 'captcha' }),
      reply.text('DONE: after captcha'),
    );
    const result = await h.run('Pass the captcha');
    expect(h.events.find((e) => e.type === 'computer.finished')).toMatchObject({ status: 'done' });
    expect(result.status).toBe('completed');
  });

  it('ends the task as blocked when the human cancels or the request expires', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${APP}/login` } } });
    h.model.enqueueFor(
      'cua',
      reply.call('request_takeover', { reason: 'Scan the QR code', kind: 'qr' }),
      reply.text('DONE: should not be requested'),
    );
    const running = h.run('Sign in');
    await waitFor(() => h.world.takeover.requests.length === 1);
    h.world.takeover.finish(h.world.takeover.lastId, { status: 'cancelled' });
    const result = await running;
    expect(h.model.requestsFor('cua')).toHaveLength(1);
    expect(h.events.find((e) => e.type === 'computer.finished')).toMatchObject({
      status: 'blocked',
    });
    expect(firstToolOutput(h.model.requestsFor('planner')[1])).toContain('Computer task blocked');
    expect(result.status).toBe('completed');
  });
});

describe('desktop screens', () => {
  const desktopWorld = {
    computer: { startUrl: `${APP}/dashboard`, capabilities: { desktopApps: true } },
  };
  const useComputer = (h: Harness) =>
    h.model.requests[0]?.tools?.find((t) => t.type === 'function' && t.name === 'use_computer');

  it('offers the screen choice only when the computer has a desktop', async () => {
    const withDesktop = cuaHarness({
      world: desktopWorld,
      model: new ScriptedModel({ script: [reply.text('x')] }),
    });
    await withDesktop.run('hi');
    const schema = useComputer(withDesktop);
    expect(
      schema?.type === 'function' ? Object.keys(schema.parameters.properties as object) : [],
    ).toContain('screen');

    const browserOnly = cuaHarness({
      world: { computer: { startUrl: `${APP}/dashboard` } },
      model: new ScriptedModel({ script: [reply.text('x')] }),
    });
    await browserOnly.run('hi');
    const plain = useComputer(browserOnly);
    expect(
      plain?.type === 'function' ? Object.keys(plain.parameters.properties as object) : [],
    ).not.toContain('screen');
  });

  it('runs a desktop task on its own lease and keeps credential fills on that screen', async () => {
    const h = cuaHarness({
      world: desktopWorld,
      model: new ScriptedModel({
        queues: {
          planner: [
            reply.call('use_computer', { task: 'Open the invoice app', screen: 'desktop' }, 'p1'),
            reply.text('Done.'),
          ],
        },
      }),
    });
    h.model.enqueueFor(
      'cua',
      reply.call('vault_fill', { field: 'password' }, 'f1'),
      reply.text('DONE: opened'),
    );
    const result = await h.run('Open the invoice app');

    expect(h.world.computerPort.acquired).toEqual([{ kind: 'desktop' }]); // the browser was never touched
    expect(String(JSON.stringify(h.model.requestsFor('cua')[0]?.input))).toContain('whole desktop');
    expect(h.world.vault.fillCalls[0]?.screenId).toBe('screen_desktop');
    expect(result.parts.find((p) => p.type === 'computer')).toMatchObject({
      screenId: 'screen_desktop',
      status: 'done',
    });
    expect(h.world.computerPort.anyHeld).toBe(false);
    expect(h.world.computerPort.leases.every((l) => l.released)).toBe(true);
  });

  it('goes back to the browser screen after a desktop task', async () => {
    const h = cuaHarness({
      world: desktopWorld,
      model: new ScriptedModel({
        queues: {
          planner: [
            reply.call('use_computer', { task: 'Open the invoice app', screen: 'desktop' }, 'p1'),
            reply.call('browser_snapshot', {}, 'b1'),
            reply.text('Done.'),
          ],
        },
      }),
    });
    h.model.enqueueFor('cua', reply.text('DONE: opened'));
    await h.run('Use the app, then check the page');
    expect(h.world.computerPort.acquired.map((a) => a.kind)).toEqual(['desktop', 'browser']);
    expect(h.world.computerPort.anyHeld).toBe(false);
  });

  it('refuses a desktop task on a computer that has no desktop', async () => {
    const h = cuaHarness({
      world: { computer: { startUrl: `${APP}/dashboard` } },
      model: new ScriptedModel({
        queues: {
          planner: [
            reply.call('use_computer', { task: 'Open the app', screen: 'desktop' }, 'p1'),
            reply.text('x'),
          ],
        },
      }),
    });
    await h.run('Open the app');
    expect(firstToolOutput(h.model.requestsFor('planner')[1])).toContain('no desktop');
    expect(h.world.computerPort.acquired).toEqual([]);
  });
});

describe('stopping and budgets', () => {
  it('aborts mid-task: no further model calls, the screen is released, the card is not left running', async () => {
    const h: Harness = cuaHarness({
      world: { computer: { startUrl: `${APP}/dashboard`, onAct: () => h.abort.abort() } },
    });
    h.model.enqueueFor(
      'cua',
      lazy(h, () => [click(h, 'statement')]),
      reply.text('DONE: should never be requested'),
    );
    const result = await h.run('Open the statement');

    expect(result.status).toBe('stopped');
    expect(h.model.requestsFor('cua')).toHaveLength(1);
    expect(h.events.find((e) => e.type === 'computer.finished')).toMatchObject({
      status: 'stopped',
    });
    expect(h.world.computerPort.leases.every((l) => l.released)).toBe(true);
    expect(result.parts.find((p) => p.type === 'computer')).toMatchObject({ status: 'error' });
  });

  it('aborts while a model call is in flight', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${APP}/dashboard` } } });
    h.model.enqueueFor('cua', () => {
      h.abort.abort();
      return new Promise<never>(() => undefined);
    });
    const result = await h.run('Work');
    expect(result.status).toBe('stopped');
  });

  it('stops after the step budget', async () => {
    const h = cuaHarness({
      world: { computer: { startUrl: `${APP}/dashboard` } },
      config: { cua: { maxSteps: 2 } },
    });
    h.model.enqueueFor(
      'cua',
      ...Array.from(
        { length: 5 },
        (_, i): ScriptStep =>
          reply.computer([{ type: 'scroll', x: 10, y: 10, scroll_x: 0, scroll_y: 100 + i }]),
      ),
    );
    await h.run('Scroll forever');
    expect(h.model.requestsFor('cua')).toHaveLength(2);
    expect(h.events.find((e) => e.type === 'computer.finished')).toMatchObject({
      status: 'budget',
      steps: 2,
    });
    expect(firstToolOutput(h.model.requestsFor('planner')[1])).toContain('Stopped after 2 steps');
  });

  it('stops after the time budget (simulated clock, no sleeping)', async () => {
    const clock = new FakeClock();
    const h = cuaHarness({
      world: { computer: { startUrl: `${APP}/dashboard`, onAct: () => clock.advance(60_000) } },
      config: { clock, cua: { maxDurationMs: 90_000 } },
    });
    h.model.enqueueFor(
      'cua',
      ...Array.from(
        { length: 5 },
        (_, i): ScriptStep =>
          reply.computer([{ type: 'scroll', x: 10, y: 10, scroll_x: 0, scroll_y: 100 + i }]),
      ),
    );
    await h.run('Scroll slowly');
    expect(h.model.requestsFor('cua')).toHaveLength(2);
    expect(firstToolOutput(h.model.requestsFor('planner')[1])).toContain('time limit');
  });

  it('stops when the model repeats the identical batch', async () => {
    const h = cuaHarness({
      world: { computer: { startUrl: `${APP}/dashboard` } },
      config: { cua: { maxRepeatedBatches: 3 } },
    });
    h.model.enqueueFor(
      'cua',
      ...Array.from(
        { length: 6 },
        (): ScriptStep =>
          reply.computer([{ type: 'scroll', x: 1, y: 1, scroll_x: 0, scroll_y: 5 }]),
      ),
    );
    await h.run('Loop');
    expect(h.events.find((e) => e.type === 'computer.finished')).toMatchObject({
      status: 'blocked',
    });
    expect(h.model.requestsFor('cua').length).toBeLessThanOrEqual(3);
  });

  it('gives up after repeated action failures', async () => {
    const h = cuaHarness({
      world: { computer: { startUrl: `${APP}/dashboard` } },
      config: { cua: { maxConsecutiveFailures: 2 } },
    });
    h.world.computer.failAct = { call: 1, index: 0, error: 'boom' };
    h.model.enqueueFor(
      'cua',
      ...Array.from(
        { length: 4 },
        (_, i): ScriptStep =>
          reply.computer([{ type: 'scroll', x: 1, y: 1, scroll_x: 0, scroll_y: i + 1 }]),
      ),
    );
    const original = h.world.computer.act.bind(h.world.computer);
    h.world.computer.act = async (s, a) => ({
      ...(await original(s, a)),
      ok: false,
      failedIndex: 0,
      error: 'boom',
    });
    await h.run('Scroll');
    expect(h.events.find((e) => e.type === 'computer.finished')).toMatchObject({ status: 'error' });
    expect(h.model.requestsFor('cua')).toHaveLength(2);
  });

  it('refuses a response with several computer calls (the API allows one screenshot per request)', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${APP}/dashboard` } } });
    h.model.enqueueFor('cua', () => ({
      output: [
        ...reply.computer([{ type: 'wait' }]).output,
        ...reply.computer([{ type: 'wait' }]).output,
      ],
    }));
    await h.run('x');
    expect(h.events.find((e) => e.type === 'computer.finished')).toMatchObject({ status: 'error' });
  });

  it('reports a computer that cannot take screenshots', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${APP}/dashboard` } } });
    h.world.computer.screenshot = () => Promise.reject(new Error('display gone'));
    await h.run('x');
    expect(h.events.find((e) => e.type === 'computer.finished')).toMatchObject({ status: 'error' });
    expect(h.world.computerPort.held).toBe(false);
  });

  it('stops when the browser lands on a private address, without showing it to the model', async () => {
    const h: Harness = cuaHarness({
      world: {
        computer: {
          startUrl: `${APP}/dashboard`,
          onAct: (_a, n) => {
            if (n === 1) h.world.computer.navigate('http://10.0.0.7/admin');
          },
        },
      },
    });
    h.model.enqueueFor(
      'cua',
      lazy(h, () => [click(h, 'statement')]),
      reply.text('DONE: never requested'),
    );
    await h.run('Open the statement');
    expect(h.model.requestsFor('cua')).toHaveLength(1);
    expect(firstToolOutput(h.model.requestsFor('planner')[1])).toContain('blocked address');
  });

  it('reports a busy screen to the planner instead of failing the run', async () => {
    const h = cuaHarness({ world: { computer: { startUrl: `${APP}/dashboard` } } });
    h.world.computerPort.held = true;
    const result = await h.run('Use the computer');
    expect(result.status).toBe('completed');
    expect(firstToolOutput(h.model.requestsFor('planner')[1])).toContain('busy with another task');
    expect(h.model.requestsFor('cua')).toHaveLength(0);
  });
});

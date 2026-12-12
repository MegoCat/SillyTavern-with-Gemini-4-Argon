import { expect, test } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

test.beforeEach(async ({ page }) => {
    await page.route('**/api/settings/save', route => route.fulfill({ json: { ok: true } }));
    await testSetup.awaitST({ page });
    await page.evaluate(() => {
        $('#chat_completion_source').val('vertexai').trigger('change');
        $('#vertexai_auth_mode').val('express').trigger('change');
        $('#vertexai_express_project_id').val('test-project').trigger('input');
        $('#model_vertexai_select').val('gemini-4-neon').trigger('change');
        $('#vertexai_express_retry_429').prop('checked', true).trigger('input');
        $('#vertexai_express_max_retries').val(7).trigger('input');
        $('#vertexai_express_max_wait_seconds').val(90).trigger('input');
        $('#stream_toggle').prop('checked', false).trigger('change');
    });
});

test('connection tests are single-flight with retries off, and unattended extensions have a budget', async ({ page }) => {
    const requests = [];
    let releaseTest;
    const blocked = new Promise(resolve => { releaseTest = resolve; });
    await page.route('**/api/backends/chat-completions/generate', async route => {
        requests.push(route.request().postDataJSON());
        await blocked;
        if (requests.length === 1) {
            await route.fulfill({ status: 429, json: { error: { message: 'Rate limited' } } });
            return;
        }
        await route.fulfill({ json: { choices: [{ message: { content: 'Hello' } }] } });
    });
    await page.evaluate(() => { $('#test_api_button').trigger('click').trigger('click'); });
    await expect.poll(() => requests.length).toBe(1);
    expect(requests[0].vertexai_express_retry_429).toBe(false);
    expect(requests[0].vertexai_retry_id).toBeUndefined();
    releaseTest();
    await expect(page.locator('#test_api_button')).not.toHaveAttribute('aria-busy', 'true');

    await page.evaluate(async () => {
        const { ChatCompletionService } = await import('/scripts/custom-request.js');
        const data = { chat_completion_source: 'vertexai', model: 'gemini-4-neon', messages: [{ role: 'user', content: 'Hi' }] };
        await ChatCompletionService.sendRequest(data, false);
        await ChatCompletionService.sendRequest(data, false, new AbortController().signal);
    });
    expect(requests).toHaveLength(3);
    expect(requests[1]).toMatchObject({ vertexai_express_retry_429: true, vertexai_express_max_retries: 3, vertexai_express_max_wait_seconds: 60 });
    expect(requests[2]).toMatchObject({ vertexai_express_retry_429: true, vertexai_express_max_retries: 7, vertexai_express_max_wait_seconds: 90 });
});

test('quiet raw generations have a finite budget even with an internal abort signal', async ({ page }) => {
    const requests = [];
    await page.route('**/api/backends/chat-completions/generate', route => {
        requests.push(route.request().postDataJSON());
        return route.fulfill({ json: { choices: [{ message: { content: 'Summary' } }] } });
    });
    await page.evaluate(async () => {
        const { generateRawData } = await import('/script.js');
        for (const [count, seconds] of [[0, 0], [1, 15]]) {
            $('#vertexai_express_max_retries').val(count).trigger('input');
            $('#vertexai_express_max_wait_seconds').val(seconds).trigger('input');
            await generateRawData({ api: 'openai', prompt: 'Summarize' });
        }
    });
    expect(requests).toMatchObject([
        { type: 'quiet', vertexai_express_retry_429: true, vertexai_express_max_retries: 3, vertexai_express_max_wait_seconds: 60 },
        { type: 'quiet', vertexai_express_retry_429: true, vertexai_express_max_retries: 1, vertexai_express_max_wait_seconds: 15 },
    ]);
    for (const request of requests) expect(request.vertexai_retry_id).toBeUndefined();
});

test('profile-genstream does not replay a final Vertex 429 or an interrupted reply', async ({ page }) => {
    const requests = [];
    await page.route('**/api/backends/chat-completions/generate', route => {
        const data = route.request().postDataJSON();
        requests.push(data);
        if (data.messages.at(-1).content === 'interrupted') {
            const packet = { candidates: [{ content: { parts: [{ text: 'Partial' }] } }] };
            return route.fulfill({ contentType: 'text/event-stream', body: 'data: ' + JSON.stringify(packet) + '\n\n' });
        }
        return route.fulfill({ status: 429, json: { error: { message: 'Rate limited' } } });
    });
    const results = await page.evaluate(async () => {
        const { SlashCommandParser } = await import('/scripts/slash-commands/SlashCommandParser.js');
        const { extensionSettings } = SillyTavern.getContext();
        const profile = {
            id: 'test-vertex', name: 'Vertex', mode: 'cc', api: 'vertexai', model: 'gemini-4-argon',
            vertexai_auth_mode: 'express', vertexai_express_project_id: 'profile-project',
        };
        extensionSettings.connectionManager.profiles.push(profile);
        const results = [];
        for (const prompt of ['disabled', 'exhausted', 'interrupted']) {
            $('#vertexai_express_retry_429').prop('checked', prompt !== 'disabled').trigger('input');
            results.push(await SlashCommandParser.commands['profile-genstream'].callback({ profile: profile.id }, prompt));
        }
        return results;
    });
    expect(results).toEqual(['', '', '']);
    expect(requests).toMatchObject([
        { stream: true, vertexai_express_retry_429: false },
        { stream: true, vertexai_express_retry_429: true, vertexai_express_max_retries: 7 },
        { stream: true, vertexai_express_retry_429: true },
    ]);
    await expect(page.locator('.streaming-display')).toHaveCount(0);
});

test('discards delayed retry data and refreshes on foreground return and page restore', async ({ page }) => {
    const started = Date.now();
    await page.clock.setFixedTime(started);
    let release;
    let polls = 0;
    const delayed = new Promise(resolve => { release = resolve; });
    await page.route('**/api/backends/chat-completions/vertex-retry', async route => {
        const count = ++polls;
        if (count === 1) await delayed;
        const now = count === 1 ? started : started + 120000;
        await route.fulfill({ json: { count, now, startedAt: started, retryAt: now + 60000 } });
    });
    await page.evaluate(async () => {
        const { watchVertexRetry } = await import('/scripts/vertex-retry.js');
        const { beginGenerationStatus, subscribeGenerationStatus } = await import('/scripts/generation-status.js');
        window.end = beginGenerationStatus('argon', () => {});
        window.counts = [];
        subscribeGenerationStatus(({ retry }) => { if (retry) window.counts.push(retry.count); });
        watchVertexRetry('delayed');
    });
    await expect.poll(() => polls).toBe(1);
    await page.clock.setFixedTime(started + 120000);
    release();
    const counts = () => page.evaluate(() => window.counts);
    await expect.poll(counts).toEqual([2]);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect.poll(counts).toEqual([2, 3]);
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
    await expect.poll(counts).toEqual([2, 3, 4]);
    await page.evaluate(() => window.end('cancelled'));
    await expect(page.locator('.vertex_retry_status')).toHaveCount(0);
});

test('an old tool round and its controls cannot overwrite or stop the next generation', async ({ page }) => {
    await page.route('**/api/backends/chat-completions/vertex-retry', route => {
        const now = Date.now();
        const { id } = route.request().postDataJSON();
        return route.fulfill({ json: { count: Number(id), now, startedAt: now, retryAt: now + 60000 } });
    });
    await page.evaluate(async () => {
        const { beginGenerationStatus, subscribeGenerationStatus } = await import('/scripts/generation-status.js');
        const { watchVertexRetry } = await import('/scripts/vertex-retry.js');
        window.stops = 0;
        window.begin = () => beginGenerationStatus('argon', () => window.stops++, true);
        window.watch = watchVertexRetry;
        subscribeGenerationStatus(state => { window.retryCount = state.retry?.count; });
        window.begin();
        window.first = watchVertexRetry('1');
    });
    const panel = page.locator('.vertex_retry_status');
    await expect(panel).toHaveCount(1);
    await page.evaluate(() => {
        window.oldStop = document.querySelector('.vertex_retry_status button:last-child');
        window.end = window.begin();
    });
    await expect(panel).toHaveCount(0);
    await page.evaluate(() => {
        window.second = window.watch('2');
        window.watch('3');
    });
    await expect.poll(() => page.evaluate(() => window.retryCount)).toBe(3);
    const state = await page.evaluate(() => {
        window.first();
        window.second();
        window.oldStop.click();
        return [window.stops, window.retryCount];
    });
    expect(state).toEqual([0, 3]);
    await expect(panel).toHaveCount(1);
    await page.evaluate(() => window.end('completed'));
    await expect(panel).toHaveCount(0);
});

for (const action of ['retry', 'stop']) {
    test(`a visible 429 wait supports ${action} without replaying the generation`, async ({ page }) => {
        const generations = [];
        const checks = [];
        let finish;
        const blocked = new Promise(resolve => { finish = resolve; });
        await page.route('**/api/backends/chat-completions/generate', async route => {
            generations.push(route.request().postDataJSON());
            await blocked;
            await route.fulfill({ json: { choices: [{ message: { content: 'Hello' } }] } });
        });
        await page.route('**/api/backends/chat-completions/vertex-retry', async route => {
            const check = route.request().postDataJSON();
            checks.push(check);
            const now = Date.now();
            const state = { count: 2, now, startedAt: now - 5000, retryAt: now + 10000 };
            await route.fulfill({ json: check.retry ? null : state });
            if (check.retry) finish();
        });
        await page.evaluate(async () => {
            const { sendOpenAIRequest } = await import('/scripts/openai.js');
            const { beginGenerationStatus, subscribeGenerationStatus } = await import('/scripts/generation-status.js');
            const controller = new AbortController();
            const end = beginGenerationStatus('gemini-4-neon', () => controller.abort());
            subscribeGenerationStatus(state => { window.retryState = state.retry; });
            window.retryDone = sendOpenAIRequest('normal', [{ role: 'user', content: 'Hi' }], controller.signal)
                .then(() => 'completed', error => error.name).finally(() => end('completed'));
        });
        const panel = page.locator('.vertex_retry_status');
        await expect(panel).toContainText('429');
        expect(await page.evaluate(() => window.retryState.count)).toBe(2);
        const id = generations[0].vertexai_retry_id;
        expect(id).toMatch(/^[\da-f-]{36}$/i);
        expect(checks).toEqual([{ id }]);
        await panel.locator('button').nth(action === 'retry' ? 0 : 1).click();
        expect(await page.evaluate(() => window.retryDone)).toBe(action === 'retry' ? 'completed' : 'AbortError');
        finish();
        await expect(panel).toHaveCount(0);
        expect(generations).toHaveLength(1);
        expect(checks).toEqual(action === 'retry' ? [{ id }, { id, retry: 2 }] : [{ id }]);
    });
}

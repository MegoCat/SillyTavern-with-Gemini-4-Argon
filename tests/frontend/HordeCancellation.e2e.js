import { expect, test } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

test('Horde cancels each abandoned task once and leaves terminal tasks alone', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('language', 'en'));
    await page.route('**/api/settings/save', route => route.fulfill({ json: { ok: true } }));
    await page.route('**/api/horde/**', route => route.fulfill({ json: [{ name: 'Test' }] }));
    await testSetup.awaitST({ page });

    const pending = page.evaluate(async () => {
        const { generateHorde, getHordeModels, horde_settings } = await import('/scripts/horde.js');
        horde_settings.models = [];
        await getHordeModels(true);
        horde_settings.models = ['Test'];
        const cancelled = [];
        const results = {};
        const originalFetch = window.fetch;
        const originalTimeout = window.setTimeout;
        let controller;
        let lastPolls = 0;
        let betweenPolls = false;
        // Run the full polling limit in memory without waiting 20 minutes.
        window.setTimeout = (fn, ms, ...args) => {
            if (ms !== 2500) return originalTimeout(fn, ms, ...args);
            queueMicrotask(() => betweenPolls ? controller.abort() : fn());
        };
        window.fetch = async (url, options) => {
            if (!String(url).startsWith('/api/horde/')) return originalFetch(url, options);
            const { prompt, taskId, lastPoll } = JSON.parse(options.body);
            if (url.endsWith('/generate-text')) return Response.json(prompt === 'invalid' ? {} : { id: prompt });
            if (url.endsWith('/cancel-task')) {
                cancelled.push(taskId);
                return Response.json({});
            }
            if (lastPoll) lastPolls++;
            switch (taskId) {
                case 'success': return Response.json({ done: true, generations: [{ text: 'ok' }] });
                case 'fault': return Response.json({ faulted: true });
                case 'impossible': return Response.json({ is_possible: false });
                case 'gone': return new Response(null, { status: 404 });
                case 'empty': return Response.json({ faulted: true, done: true }, { status: 502 });
                case 'gateway': return new Response('Bad Gateway', { status: 502 });
                case 'unavailable': return new Response(null, { status: 503 });
                case 'network': throw new TypeError('Offline');
                case 'during':
                    controller.abort();
                    options.signal.throwIfAborted();
            }
            return Response.json({ done: false });
        };
        try {
            for (const id of ['success', 'invalid', 'fault', 'impossible', 'gone', 'empty', 'gateway', 'unavailable', 'network', 'during', 'between', 'timeout']) {
                controller = new AbortController();
                betweenPolls = id === 'between';
                results[id] = await generateHorde(id, {}, controller.signal, false).then(r => r.text, e => e.name);
            }
        } finally {
            window.fetch = originalFetch;
            window.setTimeout = originalTimeout;
        }
        return { cancelled, results, lastPolls };
    });
    await page.locator('dialog[open], .popup:popover-open').filter({ hasText: 'Horde request timed out' }).locator('.popup-button-ok').click();
    const { cancelled, results, lastPolls } = await pending;
    expect(cancelled).toEqual(['gateway', 'unavailable', 'network', 'during', 'between', 'timeout']);
    expect(lastPolls).toBe(1);
    expect(results).toEqual({
        success: 'ok', invalid: 'Error', fault: 'Error', impossible: 'Error', gone: 'Error', empty: 'Error',
        gateway: 'Error', unavailable: 'Error', network: 'TypeError', during: 'AbortError', between: 'AbortError', timeout: 'Error',
    });
});

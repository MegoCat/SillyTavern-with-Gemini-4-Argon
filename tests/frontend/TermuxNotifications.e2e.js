import { expect, test } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

async function openUserSettings(page) {
    await testSetup.awaitST({ page });
    const drawer = page.locator('#user-settings-button');
    if (!await drawer.locator(':scope > .drawer-content').isVisible()) {
        await drawer.locator(':scope > .drawer-toggle').click();
    }
}

test('Termux settings preserve turn IDs and update visibility only during generation', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await page.addInitScript(() => localStorage.setItem('language', 'zh-cn'));
    const onboarding = page.locator('dialog[open]').filter({ has: page.locator('.onboarding') });
    await page.addLocatorHandler(onboarding, dialog => dialog.locator('.popup-button-ok').click());
    await page.route('**/api/settings/save', route => route.fulfill({ json: { ok: true } }));
    const updates = [];
    const requests = [];
    await page.route('**/api/termux/**', route => {
        const request = route.request();
        updates.push({ path: new URL(request.url()).pathname, headers: request.headers(), body: request.postData() });
        return route.fulfill({ status: 204 });
    });
    await page.route('**/api/backends/chat-completions/generate', route => {
        requests.push(route.request().headers());
        return route.fulfill({ json: { choices: [{ message: { content: 'ok' } }] } });
    });
    await openUserSettings(page);
    await page.locator('#termux_notifications').uncheck();
    await expect(page.locator('#termux_background_only')).toBeDisabled();
    const button = page.locator('#termux_test_notification');
    await expect(button).toHaveText('测试 Termux 通知');
    await button.click();
    await expect(button).toBeEnabled();
    expect(await button.evaluate(el => el.offsetHeight < 40 && el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(updates.map(update => update.path)).toEqual(['/api/termux/test']);
    await page.locator('#termux_notifications').check();
    await page.locator('#termux_background_only').check();
    await page.evaluate(async () => {
        const { sendOpenAIRequest, oai_settings } = await import('/scripts/openai.js');
        const { setSendButtonState } = await import('/script.js');
        Object.assign(oai_settings, { chat_completion_source: 'openai', stream_openai: false });
        for (const type of ['quiet', 'normal', 'normal']) {
            await sendOpenAIRequest(type, [{ role: 'user', content: 'private' }], null, { notificationId: 'turn-1' });
        }
        for (const [active, hidden] of [[false, false], [true, true], [true, false]]) {
            setSendButtonState(active);
            Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
            document.dispatchEvent(new Event('visibilitychange'));
        }
        setSendButtonState(false);
    });
    expect(requests[0]['x-st-termux-notify']).toBeUndefined();
    expect(requests.slice(1).map(req => req['x-st-termux-id'])).toEqual(['turn-1', 'turn-1']);
    await expect.poll(() => updates.length).toBe(3);
    const changes = updates.slice(1).sort((a, b) => Number(a.headers['x-st-termux-revision']) - Number(b.headers['x-st-termux-revision']));
    expect(changes.map(update => update.headers['x-st-termux-hidden'])).toEqual(['1', '0']);
    for (const update of changes) {
        expect(update.path).toBe('/api/termux/visibility');
        expect(update.headers['x-st-termux-tab']).toBe(requests[1]['x-st-termux-tab']);
        expect(update.body).toBeFalsy();
    }
});

test('recursive tools reuse a notification ID, cancellation stays silent and failed tools send no arguments', async ({ page }) => {
    const ids = [];
    const failures = [];
    const calls = ['lookup', null, 'stopTest', 'failTest', 'invalidateProject', 'lookup'];
    await page.route('**/api/settings/save', route => route.fulfill({ json: { ok: true } }));
    await page.route('**/api/chats/save', route => route.fulfill({ json: { ok: true } }));
    await page.route('**/api/backends/chat-completions/status', route => route.fulfill({ json: { data: [] } }));
    await page.route('**/api/backends/chat-completions/generate', route => {
        const name = calls[ids.length];
        ids.push(route.request().headers()['x-st-termux-id']);
        const part = name ? { functionCall: { name, args: { private: 'argument' } } } : { text: 'Ready' };
        return route.fulfill({ json: { responseContent: { parts: [part] }, choices: [{ message: { content: part.text || '' } }] } });
    });
    await page.route('**/api/termux/**', route => {
        const request = route.request();
        failures.push([new URL(request.url()).pathname, request.headers()['x-st-termux-id'], request.postData()]);
        return route.fulfill({ status: 204 });
    });
    await testSetup.awaitST({ page });
    await page.evaluate(async () => {
        const app = await import('/script.js');
        const { power_user } = await import('/scripts/power-user.js');
        const { oai_settings } = await import('/scripts/openai.js');
        const { ToolManager } = await import('/scripts/tool-calling.js');
        $('#main_api').val('openai').trigger('change');
        $('#chat_completion_source').val('vertexai').trigger('change');
        Object.assign(oai_settings, {
            vertexai_model: 'gemini-4-neon', vertexai_auth_mode: 'express', vertexai_express_project_id: 'test-project',
            vertexai_express_retry_429: false, stream_openai: false, function_calling: true,
        });
        Object.assign(power_user, { termux_notifications: true, termux_background_only: false, auto_swipe: false });
        power_user.auto_continue.enabled = false;
        await app.newAssistantChat({ temporary: true });
        const id = app.characters.push({ name: 'Test', avatar: 'none', chat: 'termux-test', data: { name: 'Test' } }) - 1;
        app.setCharacterId(id);
        app.setCharacterName('Test');
        app.setOnlineStatus('Ready');
        const parameters = { type: 'object', properties: {} };
        ToolManager.registerFunctionTool({ name: 'lookup', parameters, action: () => 'result' });
        ToolManager.registerFunctionTool({ name: 'stopTest', parameters, action: () => app.stopGeneration() });
        ToolManager.registerFunctionTool({ name: 'failTest', parameters, stealth: true, action: () => { throw new Error('private error'); } });
        ToolManager.registerFunctionTool({ name: 'invalidateProject', parameters, action: () => {
            oai_settings.vertexai_express_project_id = '';
            return 'Project cleared';
        } });
        for (const input of ['regular', 'cancel', 'failure', 'local failure', 'limit']) {
            if (input === 'limit') ToolManager.RECURSE_LIMIT = 0;
            $('#send_textarea').val(input);
            try {
                await app.Generate('normal');
            } catch (error) {
                if (input !== 'local failure' || !error.message.includes('Project ID')) throw error;
                oai_settings.vertexai_express_project_id = 'test-project';
            }
        }
    });
    expect(ids).toHaveLength(6);
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBe(ids[0]);
    expect(new Set(ids).size).toBe(5);
    await expect.poll(() => failures).toEqual([
        ['/api/termux/tool-failed', ids[3], null],
        ['/api/termux/tool-failed', ids[4], null],
        ['/api/termux/tool-failed', ids[5], null],
    ]);
});

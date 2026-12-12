import { expect, test } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

const reply = (text, thoughtSignature) => ({ candidates: [{ content: { parts: [{ text, thoughtSignature }] } }] });
const stop = { candidates: [{ finishReason: 'STOP' }] };
const failure = { error: { message: 'Provider unavailable' } };

async function prepareChat(page, responses) {
    const requests = [];
    const saves = [];
    await page.route('**/api/settings/save', route => route.fulfill({ json: { ok: true } }));
    await page.route('**/api/horde/**', route => route.fulfill({ json: [] }));
    await page.route('**/api/backends/chat-completions/status', route => route.fulfill({ json: { data: [] } }));
    await page.route('**/api/backends/chat-completions/generate', route => {
        const events = responses[requests.length] ?? [failure];
        requests.push(route.request().postDataJSON());
        const body = events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
        return route.fulfill({ contentType: 'text/event-stream', body });
    });
    await page.route('**/api/chats/save', route => {
        const { file_name, chat } = route.request().postDataJSON();
        if (file_name === 'interruption-test') saves.push(chat);
        return route.fulfill({ json: { ok: true } });
    });
    await testSetup.awaitST({ page });

    await page.evaluate(async () => {
        const app = await import('/script.js');
        const { power_user } = await import('/scripts/power-user.js');
        const { oai_settings } = await import('/scripts/openai.js');
        const { ToolManager } = await import('/scripts/tool-calling.js');
        const { setRequestCompressionConfig } = await import('/scripts/request-compression.js');
        setRequestCompressionConfig({ enabled: false });

        $('.popup:popover-open .popup-button-ok, dialog[open] .popup-button-ok').trigger('click');
        $('#main_api').val('openai').trigger('change');
        $('#chat_completion_source').val('vertexai').trigger('change');
        Object.assign(oai_settings, {
            vertexai_model: 'gemini-4-neon', vertexai_auth_mode: 'express', vertexai_express_project_id: 'test-project',
            vertexai_express_retry_429: false, stream_openai: true, function_calling: true, custom_prompt_post_processing: '',
        });
        Object.assign(power_user, { termux_notifications: false, smooth_streaming: false, auto_swipe: false });
        power_user.auto_continue.enabled = false;
        await app.newAssistantChat({ temporary: true });
        // The in-memory character lets Generate exercise its normal chat save path.
        const id = app.characters.push({ name: 'Assistant', avatar: 'none', chat: 'interruption-test', data: { name: 'Assistant' } }) - 1;
        app.setCharacterId(id);
        app.setCharacterName('Assistant');
        app.setOnlineStatus('Ready');
        let calls = 0;
        ToolManager.registerFunctionTool({
            name: 'testLookup', parameters: { type: 'object', properties: {} },
            action: () => 'Executed ' + ++calls,
        });
    });
    return { requests, saves };
}

async function generate(page, input, type = 'normal') {
    return page.evaluate(async ({ input, type }) => {
        const { Generate, isGenerating } = await import('/script.js');
        const { subscribeGenerationStatus } = await import('/scripts/generation-status.js');
        const states = [];
        const unsubscribe = subscribeGenerationStatus(({ outcome }) => states.push(outcome));
        $('#send_textarea').val(input);
        await Generate(type);
        unsubscribe();
        return { active: isGenerating(), outcome: states.at(-1) };
    }, { input, type });
}

test('saves partial text without its signature and continues the same reply from the notice', async ({ page }) => {
    const { requests, saves } = await prepareChat(page, [
        [reply('Partial reply', 'discard')],
        [reply('and finished.', 'new-signature'), stop],
    ]);
    expect(await generate(page, 'Start')).toEqual({ active: false, outcome: 'incomplete' });
    const partial = saves.at(-1).at(-1);
    expect(partial.mes).toBe('Partial reply');
    expect(partial.extra.generation_interrupted).toBe(true);
    expect(partial.extra.reasoning_signature).toBeFalsy();
    expect(partial.swipe_info[partial.swipe_id].extra.generation_interrupted).toBe(true);
    const button = page.locator('#chat .last_mes .generation_interrupted button');
    await expect(button).toBeVisible();
    await button.click();
    await expect.poll(() => saves.at(-1).at(-1).mes).toBe('Partial reply and finished.');
    await expect(page.locator('#chat .generation_interrupted')).toHaveCount(0);
    expect(requests).toHaveLength(2);
    expect(requests[1].type).toBe('continue');
    expect(requests[1].messages).toContainEqual({ role: 'assistant', content: 'Partial reply' });
    const completed = saves.at(-1).at(-1);
    expect(completed.extra.generation_interrupted).toBeUndefined();
    expect(completed.extra.reasoning_signature).toBe('new-signature');
    const swipe = completed.swipe_info[completed.swipe_id];
    expect(swipe.extra.generation_interrupted).toBeUndefined();
    expect(swipe.extra.reasoning_signature).toBe('new-signature');
});

test('removes an empty placeholder on provider failure and marks a partial reply on later failure', async ({ page }) => {
    const { saves } = await prepareChat(page, [[failure], [reply('Received before failure'), failure]]);
    expect(await generate(page, 'First')).toEqual({ active: false, outcome: 'failed' });
    expect(saves.at(-1).at(-1)).toMatchObject({ mes: 'First', is_user: true });
    await expect(page.locator('#chat .generation_interrupted')).toHaveCount(0);
    expect(await generate(page, 'Second')).toEqual({ active: false, outcome: 'incomplete' });
    expect(saves.at(-1).at(-1)).toMatchObject({ mes: 'Received before failure', extra: { generation_interrupted: true } });
    await expect(page.locator('#chat .last_mes .generation_interrupted button')).toBeVisible();
});

test('restores the original signed reply when regeneration fails before any text arrives', async ({ page }) => {
    const { saves } = await prepareChat(page, [[reply('Original reply.', 'original-signature'), stop], [failure]]);
    expect(await generate(page, 'Start')).toEqual({ active: false, outcome: 'completed' });
    const original = saves.at(-1).at(-1);
    expect(original.mes).toBe('Original reply.');
    expect(await generate(page, '', 'regenerate')).toEqual({ active: false, outcome: 'failed' });
    expect(saves.at(-1).at(-1)).toEqual(original);
    await expect(page.locator('#chat .last_mes .mes_text')).toHaveText('Original reply.');
    await expect(page.locator('#chat .generation_interrupted')).toHaveCount(0);
});

test('executes only a complete tool round and persists the final reply', async ({ page }) => {
    const tool = { candidates: [{ content: { parts: [{ functionCall: { name: 'testLookup' }, thoughtSignature: 'tool-signature' }] } }] };
    const { requests, saves } = await prepareChat(page, [
        [tool], [tool, stop], [reply('Final answer.'), stop], [tool, stop], [tool, reply('Visible answer.'), stop],
    ]);
    await generate(page, 'Truncated tool');
    expect(requests).toHaveLength(1);
    expect(saves.at(-1).at(-1)).toMatchObject({ is_user: true });
    expect(await generate(page, 'Try again')).toEqual({ active: false, outcome: 'completed' });
    expect(requests).toHaveLength(3);
    expect(requests.at(-1).messages.at(-2).tool_calls[0]).toMatchObject({ signature: 'tool-signature', function: { arguments: '{}' } });
    expect(requests.at(-1).messages.at(-1)).toMatchObject({ role: 'tool', content: 'Executed 1' });
    expect(saves.at(-1).at(-2).mes).not.toContain('tool-signature');
    expect(saves.at(-1).at(-1).mes).toBe('Final answer.');
    await page.evaluate(async () => {
        const { oai_settings } = await import('/scripts/openai.js');
        oai_settings.function_calling = false;
    });
    expect(await generate(page, 'Disabled tools')).toEqual({ active: false, outcome: 'failed' });
    expect(saves.at(-1).at(-1)).toMatchObject({ mes: 'Disabled tools', is_user: true });
    expect(await generate(page, 'Disabled tools with text')).toEqual({ active: false, outcome: 'completed' });
    expect(saves.at(-1).at(-1).mes).toBe('Visible answer.');
    expect(requests).toHaveLength(5);
    await expect(page.locator('#chat .generation_interrupted')).toHaveCount(0);
});

test('a manual stop keeps received text without an interruption warning', async ({ page }) => {
    const { saves } = await prepareChat(page, [[reply('Manual stop'), reply(' Ignored'), stop]]);
    await page.evaluate(async () => {
        const { eventSource, event_types, stopGeneration } = await import('/script.js');
        eventSource.once(event_types.STREAM_TOKEN_RECEIVED, () => stopGeneration());
    });
    expect(await generate(page, 'Start')).toEqual({ active: false, outcome: 'cancelled' });
    expect(saves.at(-1).at(-1).mes).toBe('Manual stop');
    await expect(page.locator('#chat .generation_interrupted')).toHaveCount(0);
});

test('continues an interrupted assistant message without sending or clearing an unsent draft', async ({ page }) => {
    const { requests, saves } = await prepareChat(page, [[reply('Partial reply')], [reply('and done.'), stop]]);
    expect(await generate(page, 'Start')).toEqual({ active: false, outcome: 'incomplete' });
    const previousLength = saves.at(-1).length;
    const input = page.locator('#send_textarea');
    const draft = 'Private unsent draft';
    await input.fill(draft);
    await page.locator('#chat .last_mes .generation_interrupted button').click();
    await expect.poll(() => requests.length).toBe(2);
    expect(requests[1].type).toBe('continue');
    expect(JSON.stringify(requests[1].messages)).not.toContain(draft);
    await expect.poll(() => saves.at(-1).at(-1).mes).toBe('Partial reply and done.');
    expect(saves.at(-1)).toHaveLength(previousLength);
    expect(saves.at(-1).at(-1).is_user).toBe(false);
    await expect(input).toHaveValue(draft);
    await expect(page.locator('#chat .generation_interrupted')).toHaveCount(0);
});

test('cancelling regeneration during reasoning restores the original signed reply', async ({ page }) => {
    const thought = { candidates: [{ content: { parts: [{ thought: true, text: 'Preparing' }] } }] };
    const { saves } = await prepareChat(page, [
        [reply('Original reply.', 'original-signature'), stop],
        [thought, reply('Should not arrive.'), stop],
    ]);
    expect(await generate(page, 'Start')).toEqual({ active: false, outcome: 'completed' });
    const original = saves.at(-1).at(-1);
    // Cancel on the first reasoning chunk, after the placeholder exists and before any reply text.
    await page.evaluate(async () => {
        const { stopGeneration } = await import('/script.js');
        const { eventSource, event_types } = await import('/scripts/events.js');
        eventSource.once(event_types.STREAM_TOKEN_RECEIVED, stopGeneration);
    });
    expect(await generate(page, '', 'regenerate')).toEqual({ active: false, outcome: 'cancelled' });
    expect(saves.at(-1).at(-1)).toEqual(original);
    await expect(page.locator('#chat .last_mes .mes_text')).toHaveText('Original reply.');
    await expect(page.locator('#chat .generation_interrupted')).toHaveCount(0);
});

test('regeneration restores the signed reply when the request after a tool call fails', async ({ page }) => {
    const tool = { candidates: [{ content: { parts: [{ functionCall: { name: 'testLookup' } }] } }] };
    const { requests, saves } = await prepareChat(page, [
        [reply('Original reply.', 'original-signature'), stop],
        [tool, stop],
        [failure],
    ]);
    expect(await generate(page, 'Start')).toEqual({ active: false, outcome: 'completed' });
    const original = saves.at(-1).at(-1);
    expect(await generate(page, '', 'regenerate')).toEqual({ active: false, outcome: 'failed' });
    expect(requests).toHaveLength(3);
    expect(requests.at(-1).messages.at(-1)).toMatchObject({ role: 'tool', content: 'Executed 1' });
    expect(saves.at(-1).at(-1)).toEqual(original);
    await expect(page.locator('#chat .last_mes .mes_text')).toHaveText('Original reply.');
    await expect(page.locator('#chat .generation_interrupted')).toHaveCount(0);
});

test('restores the interrupted swipe after reload and keeps both replies when the next swipe fails', async ({ page }) => {
    await page.route('**/api/chats/**', route => route.fulfill({ json: [] }));
    await page.route('**/api/**/generate**', route => route.abort());
    const { requests, saves } = await prepareChat(page, [
        [reply('Original.', 'original-signature'), stop], [reply('Partial.', 'discard')], [failure],
    ]);
    await page.route('**/api/chats/get', route => route.fulfill({ json: saves.at(-1) }));
    const swipe = direction => page.evaluate(async direction => {
        const { swipe } = await import('/script.js');
        await swipe(null, direction, { forceDuration: 0 });
    }, direction);
    const text = page.locator('#chat .last_mes .mes_text');
    const notice = page.locator('#chat .last_mes .generation_interrupted button');
    await generate(page, 'Start');
    await swipe('right');
    await page.evaluate(async () => (await import('/script.js')).reloadCurrentChat());
    await expect(text).toHaveText('Partial.');
    await expect(notice).toBeVisible();
    await swipe('left');
    await expect(text).toHaveText('Original.');
    await expect(notice).toHaveCount(0);
    await swipe('right');
    await expect(notice).toBeVisible();
    await swipe('right');
    expect(requests).toHaveLength(3);
    await expect(text).toHaveText('Partial.');
    await expect(notice).toBeVisible();
    const message = saves.at(-1).at(-1);
    expect(message.swipes).toEqual(['Original.', 'Partial.']);
    expect(message.swipe_id).toBe(1);
    expect(message.swipe_info[0].extra.reasoning_signature).toBe('original-signature');
    expect(message.swipe_info[1].extra.generation_interrupted).toBe(true);
    expect(message.swipe_info[1].extra.reasoning_signature).toBeFalsy();
});

import { expect, test } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

test.beforeEach(async ({ page }) => {
    await page.route('**/api/settings/save', route => route.fulfill({ json: { ok: true } }));
    await page.route('**/api/backends/chat-completions/status', route => route.fulfill({ json: { data: [] } }));
    await page.route('**/api/backends/chat-completions/generate', route => route.fulfill({ json: { choices: [{ message: { content: 'Hello' } }] } }));
    await testSetup.awaitST({ page });
    await page.evaluate(() => {
        $('#chat_completion_source').val('vertexai').trigger('change');
        $('#vertexai_auth_mode').val('express').trigger('change');
        $('#model_vertexai_select').val('gemini-2.5-pro').trigger('change');
        $('#vertexai_region').val('us-central1').trigger('change');
        $('#vertexai_express_project_id').val('active-project').trigger('input');
    });
});

test('remembers each Gemini 4 region independently and restores legacy controls', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { oai_settings, getChatCompletionPreset } = await import('/scripts/openai.js');
        const select = model => $('#model_vertexai_select').val(model).trigger('change');
        const region = () => $('#vertexai_region').val();
        select('gemini-4-argon');
        const initial = region();
        $('#vertexai_region').val(' eu ').trigger('change');
        select('gemini-4-carbon');
        const carbon = region();
        $('#vertexai_region').val('us').trigger('change');
        select('gemini-4-argon');
        const saved = getChatCompletionPreset().vertexai_region;
        const disabled = ['temp_openai', 'top_p_openai', 'top_k_openai', 'temp_counter_openai', 'top_p_counter_openai', 'top_k_counter_openai']
            .every(id => document.getElementById(id).disabled);
        const argon = region();
        select('gemini-4-carbon');
        const remembered = region();
        select('gemini-2.5-pro');
        return { initial, carbon, argon, saved, disabled, remembered, legacy: region(), shared: oai_settings.vertexai_region,
            enabled: !$('#temp_openai').prop('disabled'), max: $('#openai_max_tokens').attr('max') };
    });
    expect(result).toEqual({
        initial: 'global', carbon: 'global', argon: 'eu', saved: 'eu', disabled: true, remembered: 'us',
        legacy: 'us-central1', shared: 'us-central1', enabled: true, max: '128000',
    });
});

test('accounts for streaming and quiet output limits without changing the saved preference', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { oai_settings, createGenerationParameters, getChatCompletionResponseTokens } = await import('/scripts/openai.js');
        const { getMaxPromptTokens } = await import('/script.js');
        $('#main_api').val('openai').trigger('change');
        const tokens = async type => (await createGenerationParameters(oai_settings, oai_settings.vertexai_model, type, [])).generate_data.max_tokens;
        $('#model_vertexai_select').val('gemini-4-carbon').trigger('change');
        $('#openai_max_context').val(131072).trigger('input');
        $('#openai_max_tokens').val(100000).trigger('input');
        $('#openai_reasoning_effort').val('max').trigger('input');
        $('#stream_toggle').prop('checked', true).trigger('change');
        const streaming = [getChatCompletionResponseTokens(), await tokens('normal'), Number($('#openai_max_tokens').attr('max'))];
        const quiet = [getChatCompletionResponseTokens(oai_settings, 'quiet'), await tokens('quiet')];
        const prompt = [getMaxPromptTokens(), getMaxPromptTokens(null, 'quiet'), getMaxPromptTokens(500)];
        $('#stream_toggle').prop('checked', false).trigger('change');
        const regular = [getChatCompletionResponseTokens(), await tokens('normal'), Number($('#openai_max_tokens').attr('max'))];
        const carbon = $('#gemini4_effort').text();
        $('#model_vertexai_select').val('gemini-4-neon').trigger('change');
        const neon = $('#gemini4_effort').text();
        return { streaming, quiet, regular, carbon, neon, prompt, saved: oai_settings.openai_max_tokens, neonLimit: await tokens('normal') };
    });
    expect(result).toEqual({
        streaming: [65536, 65536, 65536], quiet: [32768, 32768], regular: [32768, 32768, 32768],
        prompt: [65536, 98304, 130572],
        carbon: expect.stringContaining('HIGH'), neon: expect.stringContaining('XHIGH'), saved: 100000, neonLimit: 65536,
    });
    expect(result.carbon).not.toContain('XHIGH');
});

test('validates direct Gemini 4 requests before sending and allows Full and proxy requests', async ({ page }) => {
    const requests = [];
    page.on('request', request => {
        if (request.url().endsWith('/api/backends/chat-completions/generate')) requests.push(request.postDataJSON());
    });
    const result = await page.evaluate(async () => {
        const { sendOpenAIRequest } = await import('/scripts/openai.js');
        const { ChatCompletionService } = await import('/scripts/custom-request.js');
        $('#model_vertexai_select').val('gemini-4-neon').trigger('change');
        $('#vertexai_express_project_id').val('   ').trigger('input');
        const messages = [{ role: 'user', content: 'Hi' }];
        const error = await sendOpenAIRequest('quiet', messages).catch(error => error.message);
        const hint = $('#vertexai_configuration_error').text();
        $('#vertexai_auth_mode').val('full').trigger('change');
        const hidden = $('#vertexai_configuration_error').prop('hidden');
        await sendOpenAIRequest('quiet', messages);
        await ChatCompletionService.sendRequest({
            chat_completion_source: 'vertexai', model: 'gemini-4-neon', messages, max_tokens: 100,
            vertexai_auth_mode: 'express', reverse_proxy: 'https://proxy.example',
        }, false);
        return { error, hint, hidden };
    });
    expect(result.error).toBeTruthy();
    expect(result.error).toBe(result.hint);
    expect(result.hidden).toBe(true);
    expect(requests.map(request => request.vertexai_auth_mode)).toEqual(['full', 'express']);
});

test('uses the profile secret, region and project without a preset and respects per-request overrides', async ({ page }) => {
    const requests = [];
    page.on('request', request => {
        if (request.url().endsWith('/api/backends/chat-completions/generate')) requests.push(request.postDataJSON());
    });
    await page.evaluate(async () => {
        const { ConnectionManagerRequestService } = await import('/scripts/extensions/shared.js');
        const { ChatCompletionService } = await import('/scripts/custom-request.js');
        const { secret_state, SECRET_KEYS } = await import('/scripts/secrets.js');
        const { extensionSettings } = SillyTavern.getContext();
        const base = { mode: 'cc', api: 'vertexai', model: 'gemini-4-argon', 'api-url': 'eu' };
        extensionSettings.connectionManager = { profiles: [
            { ...base, id: 'explicit', 'secret-id': 'selected', vertexai_auth_mode: 'express', vertexai_express_project_id: 'selected-project' },
            { ...base, id: 'legacy', 'secret-id': 'service-account' },
        ] };
        secret_state[SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT] = [{ id: 'service-account' }];
        const options = { includePreset: false, extractData: false };
        await ConnectionManagerRequestService.sendRequest('explicit', 'Hello', 100000, options);
        await ConnectionManagerRequestService.sendRequest('explicit', 'Hello', 50, options, { vertexai_express_project_id: 'override-project', vertexai_region: 'us' });
        await ConnectionManagerRequestService.sendRequest('legacy', 'Hello', 50, options);
        await ChatCompletionService.sendRequest({ chat_completion_source: 'vertexai', model: 'gemini-4-neon', messages: [], max_tokens: 100 }, false);
    });
    expect(requests).toMatchObject([
        { vertexai_auth_mode: 'express', vertexai_express_project_id: 'selected-project', vertexai_region: 'eu', secret_id: 'selected', max_tokens: 32768 },
        { vertexai_express_project_id: 'override-project', vertexai_region: 'us', secret_id: 'selected' },
        { vertexai_auth_mode: 'full', secret_id: 'service-account' },
        { vertexai_auth_mode: 'express', vertexai_express_project_id: 'active-project', vertexai_region: 'global' },
    ]);
});

test('applies and updates a Vertex connection profile with the correct model region', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { eventSource, event_types } = await import('/script.js');
        const { oai_settings } = await import('/scripts/openai.js');
        const { extensionSettings } = SillyTavern.getContext();
        $('#main_api').val('openai').trigger('change');
        $('#vertexai_auth_mode').val('full').trigger('change');
        const profile = {
            id: 'test-vertex', name: 'Vertex', mode: 'cc', api: 'vertexai', model: 'gemini-4-argon', 'api-url': 'eu',
            vertexai_auth_mode: 'express', vertexai_express_project_id: 'profile-project',
        };
        extensionSettings.connectionManager.profiles.push(profile);
        const loaded = () => new Promise(resolve => eventSource.once(event_types.CONNECTION_PROFILE_LOADED, resolve));
        const selected = loaded();
        const profiles = document.getElementById('connection_profiles');
        profiles.add(new Option(profile.name, profile.id, true, true));
        profiles.dispatchEvent(new Event('change'));
        await selected;
        const applied = [oai_settings.vertexai_auth_mode, oai_settings.vertexai_express_project_id, oai_settings.vertexai_model, $('#vertexai_region').val()];
        $('#vertexai_express_project_id').val('updated-project').trigger('input');
        $('#vertexai_region').val('us').trigger('change');
        const updated = loaded();
        document.getElementById('update_connection_profile').click();
        await updated;
        return { applied, saved: [profile.vertexai_auth_mode, profile.vertexai_express_project_id, profile['api-url']], shared: oai_settings.vertexai_region };
    });
    expect(result).toEqual({
        applied: ['express', 'profile-project', 'gemini-4-argon', 'eu'],
        saved: ['express', 'updated-project', 'us'], shared: 'us-central1',
    });
});

test('merges Vertex presets with explicit connection fields before resolving the request', async ({ page }) => {
    const payload = await page.evaluate(async () => {
        const { ChatCompletionService } = await import('/scripts/custom-request.js');
        const preset = {
            chat_completion_source: 'vertexai', vertexai_auth_mode: 'express',
            vertexai_express_project_id: 'preset-project', vertexai_region: 'eu',
            openai_max_tokens: 100000, stream_openai: true,
        };
        const base = { chat_completion_source: 'vertexai', model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'Hi' }] };
        $('#model_vertexai_select').val('gemini-4-carbon').trigger('change');
        $('#vertexai_region').val('us').trigger('change');
        const fromPreset = await ChatCompletionService.presetToGeneratePayload(preset, {}, { ...base });
        const fromProfile = await ChatCompletionService.presetToGeneratePayload(preset, {}, {
            ...base, vertexai_auth_mode: 'full', vertexai_region: 'global', secret_id: 'service-account', stream: true,
        });
        const withOverride = await ChatCompletionService.presetToGeneratePayload(preset, {}, { ...base, stream: true, max_tokens: 500 });
        return [fromPreset, fromProfile, withOverride];
    });
    expect(payload).toMatchObject([
        { vertexai_auth_mode: 'express', vertexai_region: 'eu', vertexai_express_project_id: 'preset-project', stream: false, max_tokens: 32768 },
        { vertexai_auth_mode: 'full', vertexai_region: 'global', secret_id: 'service-account', stream: true, max_tokens: 65536 },
        { stream: true, max_tokens: 500 },
    ]);
});

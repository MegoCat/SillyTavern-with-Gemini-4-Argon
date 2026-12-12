import { expect, test } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

test('main Vertex chat sends this tab’s active credential ID only for direct requests', async ({ page }) => {
    const requests = [];
    await page.route('**/api/settings/save', route => route.fulfill({ json: { ok: true } }));
    await page.route('**/api/backends/chat-completions/status', route => route.fulfill({ json: { data: [] } }));
    await page.route('**/api/backends/chat-completions/generate', route => {
        requests.push(route.request().postDataJSON());
        return route.fulfill({ json: { choices: [{ message: { content: 'Hello' } }] } });
    });
    await testSetup.awaitST({ page });
    await page.evaluate(async () => {
        const { eventSource, event_types } = await import('/script.js');
        const { oai_settings, sendOpenAIRequest } = await import('/scripts/openai.js');
        const { SECRET_KEYS, secret_state } = await import('/scripts/secrets.js');
        const { accountStorage } = await import('/scripts/util/AccountStorage.js');
        const { getStringHash } = await import('/scripts/utils.js');
        secret_state[SECRET_KEYS.VERTEXAI] = [{ id: 'other-key', active: false }, { id: 'tab-key', active: true }];
        secret_state[SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT] = [{ id: 'other-account', active: false }, { id: 'tab-account', active: true }];
        Object.assign(oai_settings, {
            chat_completion_source: 'vertexai', vertexai_model: 'gemini-4-carbon', stream_openai: false,
            vertexai_express_project_id: 'tab-project', vertexai_auth_mode: 'express', reverse_proxy: '',
        });
        const send = () => sendOpenAIRequest('normal', [{ role: 'user', content: 'Hello' }], new AbortController().signal);
        await send();
        oai_settings.vertexai_auth_mode = 'full';
        await send();
        eventSource.once(event_types.CHAT_COMPLETION_SETTINGS_READY, data => { data.secret_id = 'other-account'; });
        await send();
        oai_settings.reverse_proxy = 'https://proxy.example';
        accountStorage.setItem(`Proxy_SkipConfirm_${getStringHash(oai_settings.reverse_proxy)}`, 'true');
        await send();
    });
    expect(requests).toMatchObject([
        { vertexai_auth_mode: 'express', vertexai_express_project_id: 'tab-project', secret_id: 'tab-key' },
        { vertexai_auth_mode: 'full', secret_id: 'tab-account' },
        { vertexai_auth_mode: 'full', secret_id: 'other-account' },
        { reverse_proxy: 'https://proxy.example' },
    ]);
    expect(requests[3]).not.toHaveProperty('secret_id');
});

test('a missing or mismatched Vertex credential cannot pair a new project with the active key', async ({ page }) => {
    await page.route('**/api/settings/save', route => route.fulfill({ json: { ok: true } }));
    await page.route('**/api/backends/chat-completions/status', route => route.fulfill({ json: { data: [] } }));
    await testSetup.awaitST({ page });

    const rotations = [];
    const keys = {
        api_key_vertexai: [{ id: 'previous-key', label: 'deleted-id', active: true }, { id: 'inactive-key', active: false }],
        vertexai_service_account_json: [{ id: 'service-account', active: false }],
    };
    await page.route('**/api/secrets/read', route => route.fulfill({ json: keys }));
    await page.route('**/api/secrets/rotate', route => {
        const { key, id } = route.request().postDataJSON();
        rotations.push({ key, id });
        // Emulate a stale Express credential that could not be activated.
        if (id === 'service-account') keys.vertexai_service_account_json[0].active = true;
        return route.fulfill({ status: 204 });
    });

    const result = await page.evaluate(async () => {
        const { eventSource, event_types } = await import('/script.js');
        const { oai_settings, proxies } = await import('/scripts/openai.js');
        const { readSecretState } = await import('/scripts/secrets.js');
        const { extensionSettings } = SillyTavern.getContext();
        const manager = extensionSettings.connectionManager;
        const profiles = document.getElementById('connection_profiles');
        await readSecretState();
        $('#main_api').val('openai').trigger('change');
        $('#chat_completion_source').val('vertexai').trigger('change');
        $('#vertexai_auth_mode').val('express').trigger('change');
        $('#vertexai_express_project_id').val('previous-project').trigger('input');
        const select = async (name, options = {}) => {
            const profile = {
                name, id: name, mode: 'cc', api: 'vertexai', model: 'gemini-4-carbon',
                vertexai_auth_mode: 'express', vertexai_express_project_id: 'next-project', ...options,
            };
            manager.profiles.push(profile);
            profiles.add(new Option(profile.name, profile.id, true, true));
            const loaded = new Promise(resolve => eventSource.once(event_types.CONNECTION_PROFILE_LOADED, resolve));
            profiles.dispatchEvent(new Event('change'));
            return [await loaded, profiles.value, manager.selectedProfile, oai_settings.vertexai_auth_mode, oai_settings.vertexai_express_project_id];
        };
        await select('previous', { vertexai_express_project_id: 'previous-project' });
        const rejected = [];
        for (const id of ['deleted-id', 'service-account', 'inactive-key']) {
            rejected.push(await select(id, { 'secret-id': id }));
        }
        const legacy = await select('legacy', { 'secret-id': 'service-account', vertexai_auth_mode: undefined, vertexai_express_project_id: undefined });
        const proxy = { name: 'Test proxy', url: 'https://proxy.example', password: '' };
        proxies.push(proxy);
        $('#openai_proxy_preset').append(new Option(proxy.name, proxy.name));
        const proxied = await select('proxied', { 'secret-id': 'deleted-id', proxy: proxy.name });
        return { rejected, legacy, proxied, url: oai_settings.reverse_proxy };
    });
    expect(result.rejected).toEqual(Array(3).fill(['<None>', 'previous', 'previous', 'express', 'previous-project']));
    expect(result.legacy).toEqual(['legacy', 'legacy', 'legacy', 'full', 'previous-project']);
    expect(result.proxied[0]).toBe('proxied');
    expect(result.url).toBe('https://proxy.example');
    expect(rotations).toEqual([
        { key: 'api_key_vertexai', id: 'inactive-key' },
        { key: 'vertexai_service_account_json', id: 'service-account' },
    ]);
});

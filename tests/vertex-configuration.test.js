import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setConfigFilePath } from '../src/util.js';
import { getGeminiOutputTokens, getVertexRegion } from '../public/scripts/util/gemini.js';

setConfigFilePath(fileURLToPath(new URL('../default/config.yaml', import.meta.url)));
const { SECRET_KEYS } = await import('../src/endpoints/secrets.js');
const readSecret = jest.fn();
const fetch = jest.fn();
jest.unstable_mockModule('../src/endpoints/secrets.js', () => ({ SECRET_KEYS, readSecret }));
jest.unstable_mockModule('node-fetch', () => ({ default: fetch }));
const { getGoogleApiConfig } = await import('../src/endpoints/google.js');

function configure(body, model = 'gemini-4-carbon') {
    return getGoogleApiConfig({
        body: { chat_completion_source: 'vertexai', vertexai_express_project_id: 'test-project', ...body },
        user: { directories: {} },
    }, model);
}

describe('Vertex configuration', () => {
    beforeEach(() => {
        fetch.mockReset();
        readSecret.mockReset();
    });

    test('resolves only the selected API key and fails if the selected secret is missing', async () => {
        readSecret.mockImplementation((_directories, _key, id) => id === 'missing' ? '' : id ?? 'active');
        expect((await configure({ secret_id: 'other' })).headers['x-goog-api-key']).toBe('other');
        expect((await configure({})).headers['x-goog-api-key']).toBe('active');
        await expect(configure({ secret_id: 'missing' })).rejects.toThrow('selected key was not found');
        expect(readSecret).toHaveBeenCalledTimes(3);
        expect(fetch).not.toHaveBeenCalled();
    });

    test('rejects a missing or invalid service account without exposing its value', async () => {
        const params = { vertexai_auth_mode: 'full', secret_id: 'removed' };
        await expect(configure(params)).rejects.toThrow('selected Vertex AI service account was not found');
        readSecret.mockReturnValue('private-key-material');
        await expect(configure(params)).rejects.toThrow(/^Invalid Vertex AI service account JSON\.$/);
        expect(fetch).not.toHaveBeenCalled();
    });

    test('reads the selected service account once for both the token and the project', async () => {
        const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
        readSecret.mockImplementation((_directories, _key, id) => JSON.stringify({
            project_id: id ?? 'active',
            client_email: (id ?? 'active') + '@example.com',
            private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
        }));
        fetch.mockResolvedValue({ ok: true, json: async () => ({ access_token: 'selected-token' }) });
        const config = await configure({ secret_id: 'selected', vertexai_auth_mode: 'full', vertexai_region: 'eu' });
        expect(readSecret).toHaveBeenCalledTimes(1);
        expect(readSecret).toHaveBeenCalledWith({}, SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT, 'selected');
        const assertion = fetch.mock.calls[0][1].body.get('assertion');
        expect(JSON.parse(Buffer.from(assertion.split('.')[1], 'base64url').toString()).iss).toBe('selected@example.com');
        expect(config.url).toContain('/projects/selected/locations/eu/');
        expect(config.headers.Authorization).toBe('Bearer selected-token');
    });

    test('rejects invalid Gemini 4 locations before authentication and leaves proxies alone', async () => {
        const data = { vertexai_region: 'asia-south1', vertexai_express_project_id: '' };
        await expect(configure(data)).rejects.toThrow('global, us, or eu');
        const proxy = await configure({ ...data, reverse_proxy: 'https://proxy.example', proxy_password: 'proxy' });
        expect(proxy.url).toContain('https://proxy.example/v1/');
        expect(readSecret).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });

    test('keeps version suffixes without repeating direct Vertex model resource prefixes', async () => {
        readSecret.mockReturnValue('test-key');
        const { url } = await configure({}, 'models/gemini-4-neon-001');
        expect(url).toContain('/publishers/google/models/gemini-4-neon-001:generateContent');
    });

    test('uses model-specific locations and keeps older shared settings usable', () => {
        const settings = { vertexai_region: 'us-central1', vertexai_gemini4_regions: { 'gemini-4-carbon': 'eu' } };
        expect(getVertexRegion(settings, 'gemini-4-carbon-001')).toBe('eu');
        expect(getVertexRegion(settings, 'gemini-4-neon')).toBe('global');
        expect(getVertexRegion(settings, 'gemini-2.5-pro')).toBe('us-central1');
        expect(getVertexRegion({ vertexai_region: ' US ' }, 'gemini-4-argon')).toBe('us');
        expect(getVertexRegion({ vertexai_region: 'asia-south1' }, 'gemini-4-argon')).toBe('global');
        expect(getVertexRegion({ vertexai_gemini4_regions: { 'gemini-4-argon': 'asia-south1' } }, 'gemini-4-argon')).toBe('asia-south1');
    });

    test.each([
        ['gemini-4-argon', false, 32768],
        ['gemini-4-carbon-001', false, 32768],
        ['gemini-4-carbon', true, 65536],
        ['gemini-4-neon', false, 65536],
        ['gemini-2.5-pro', false, 100000],
    ])('limits the output budget on %s with stream=%s', (model, stream, limit) => {
        expect(getGeminiOutputTokens(model, stream, 100000)).toBe(limit);
        expect(getGeminiOutputTokens(model, stream, 1024)).toBe(1024);
        expect(getGeminiOutputTokens(model, stream, undefined)).toBeUndefined();
    });
});

import { expect, test } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

async function setHidden(page, hidden) {
    await page.evaluate(value => {
        Object.defineProperty(document, 'hidden', { configurable: true, value });
        document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
}

async function loadApp(page) {
    await testSetup.awaitST({ page });
    // First-run onboarding removes the loader before controls and account settings are ready.
    const onboarding = page.locator('dialog[open], .popup:popover-open').filter({ has: page.locator('.onboarding') });
    const ready = page.locator('#background_pip_auto:enabled, #background_pip_status:not([hidden])');
    await onboarding.or(ready).first().waitFor({ state: 'attached' });
    if (await onboarding.count()) await onboarding.locator('.popup-button-ok').click();
    await expect(ready).toBeAttached();
}

async function openSettingsDrawer(page, selector) {
    await loadApp(page);
    const drawer = page.locator(selector);
    if (!await drawer.locator(':scope > .drawer-content').isVisible()) {
        await drawer.locator(':scope > .drawer-toggle').click();
    }
}

test.beforeEach(async ({ page }) => {
    await page.route('**/api/settings/save', route => route.fulfill({ json: { ok: true } }));
});

test('keeps the same document PiP window across foreground returns, including a late grant', async ({ page }) => {
    await page.addInitScript(() => {
        const pip = {
            window: null,
            requests: 0,
            requestWindow() {
                this.requests++;
                return new Promise(resolve => {
                    this.grant = () => {
                        this.window = Object.assign(new EventTarget(), {
                            document: document.implementation.createHTMLDocument(),
                            close: () => { this.window = null; },
                        });
                        resolve(this.window);
                    };
                });
            },
        };
        Object.defineProperty(window, 'documentPictureInPicture', { value: pip });
        Object.defineProperty(navigator, 'mediaSession', { value: {
            setActionHandler(action, callback) {
                if (action === 'enterpictureinpicture') this.enter = callback;
            },
        } });
    });
    await openSettingsDrawer(page, '#user-settings-button');
    await expect(page.locator('#background_pip_auto')).toBeEnabled();
    await page.locator('#background_pip_auto').check();
    await setHidden(page, true);
    await page.evaluate(() => navigator.mediaSession.enter());
    expect(await page.evaluate(() => window.documentPictureInPicture.requests)).toBe(1);
    await setHidden(page, false);
    await page.evaluate(() => window.documentPictureInPicture.grant());
    expect(await page.evaluate(() => window.documentPictureInPicture.window.document.title)).toBe('SillyTavern');

    await setHidden(page, true);
    await setHidden(page, false);
    expect(await page.evaluate(() => window.documentPictureInPicture.requests)).toBe(1);
    expect(await page.evaluate(() => window.documentPictureInPicture.window.document.title)).toBe('SillyTavern');

    await page.evaluate(() => document.getElementById('background_pip_auto').click());
    expect(await page.evaluate(() => window.documentPictureInPicture.window)).toBeNull();
    await setHidden(page, true);
    expect(await page.evaluate(() => window.documentPictureInPicture.requests)).toBe(1);
    expect(await page.evaluate(() => navigator.mediaSession.enter)).toBeNull();

    await setHidden(page, false);
    await page.locator('#background_pip_auto').check();
    await setHidden(page, true);
    const grantPrevious = await page.evaluateHandle(() => window.documentPictureInPicture.grant);
    await setHidden(page, false);
    await page.locator('#background_pip_auto').uncheck();
    await page.locator('#background_pip_open').click();
    await grantPrevious.evaluate(grant => grant());
    expect(await page.evaluate(() => window.documentPictureInPicture.window)).toBeNull();
    await page.evaluate(() => window.documentPictureInPicture.grant());
    expect(await page.evaluate(() => window.documentPictureInPicture.window.document.title)).toBe('SillyTavern');
});

test('a foreground click reopens document PiP while the browser still reports the closed window', async ({ page }) => {
    await page.addInitScript(() => {
        const pip = {
            window: null,
            requests: 0,
            async requestWindow() {
                this.requests++;
                const win = Object.assign(new EventTarget(), {
                    document: document.implementation.createHTMLDocument(),
                    closed: false,
                    close() { this.closed = true; },
                });
                this.window = win;
                return win;
            },
        };
        Object.defineProperty(window, 'documentPictureInPicture', { value: pip });
    });
    await openSettingsDrawer(page, '#user-settings-button');
    const button = page.locator('#background_pip_open');
    await button.click();
    await setHidden(page, true);
    await setHidden(page, false);
    const oldWindow = await page.evaluateHandle(() => window.documentPictureInPicture.window);
    expect(await oldWindow.evaluate(win => win.closed)).toBe(false);
    await oldWindow.evaluate(win => win.close());
    await button.click();
    expect(await page.evaluate(() => window.documentPictureInPicture.requests)).toBe(2);
    await oldWindow.evaluate(win => win.dispatchEvent(new Event('pagehide')));
    await setHidden(page, true);
    await setHidden(page, false);
    expect(await page.evaluate(() => window.documentPictureInPicture.window.closed)).toBe(false);
    await page.evaluate(() => window.documentPictureInPicture.window.close());
    await button.click();
    expect(await page.evaluate(() => window.documentPictureInPicture.requests)).toBe(3);
});

test('a manual video window stays open and playing on return after an automatic request was denied', async ({ page }) => {
    await page.addInitScript(() => {
        localStorage.setItem('language', 'zh-cn');
        let active = null;
        let needsClick = true;
        Object.defineProperty(window, 'documentPictureInPicture', { value: undefined });
        Object.defineProperty(document, 'pictureInPictureEnabled', { value: true });
        Object.defineProperty(document, 'pictureInPictureElement', { get: () => active });
        HTMLVideoElement.prototype.requestPictureInPicture = async function () {
            if (needsClick && document.hidden) throw new DOMException('Click required', 'NotAllowedError');
            needsClick = false;
            active = this;
        };
        document.exitPictureInPicture = () => new Promise(resolve => {
            window.finishVideoExit = () => { active = null; resolve(); };
        });
    });
    await openSettingsDrawer(page, '#user-settings-button');
    await expect(page.locator('#background_pip_auto')).toBeEnabled();
    await page.locator('#background_pip_auto').check();
    const video = page.locator('video[src="/img/picture-in-picture.mp4"]');
    await expect.poll(() => video.evaluate(el => el.readyState)).toBeGreaterThan(0);
    await setHidden(page, true);
    await setHidden(page, false);
    await expect(page.locator('.toast-info').filter({ hasText: '在魔棒菜单中选择“画中画”' })).toHaveCount(1);
    await page.locator('#background_pip_open').click();
    expect(await video.evaluate(el => document.pictureInPictureElement === el)).toBe(true);
    await setHidden(page, true);
    await setHidden(page, false);
    await expect.poll(() => video.evaluate(el => document.pictureInPictureElement === el && !el.paused)).toBe(true);
    expect(await page.evaluate(() => typeof window.finishVideoExit)).toBe('undefined');
    await page.locator('#background_pip_auto').uncheck();
    await page.evaluate(() => window.finishVideoExit());
    expect(await video.evaluate(el => el.paused && !document.pictureInPictureElement)).toBe(true);
});

for (const { api, requestsBeforeExit } of [{ api: 'standard', requestsBeforeExit: 2 }, { api: 'webkit', requestsBeforeExit: 1 }]) {
    test(`reopens ${api} video PiP across a delayed exit after disabling the setting`, async ({ page }) => {
        await page.addInitScript(api => {
            let active = null;
            const state = { opens: 0, finishExit: null };
            window.pipTest = state;
            Object.defineProperty(window, 'documentPictureInPicture', { value: undefined });
            Object.defineProperty(document, 'pictureInPictureEnabled', { value: api === 'standard' });
            const proto = HTMLVideoElement.prototype;
            if (api === 'standard') {
                Object.defineProperty(document, 'pictureInPictureElement', { get: () => active });
                proto.requestPictureInPicture = async function () {
                    active = this;
                    state.opens++;
                };
                document.exitPictureInPicture = () => new Promise(resolve => {
                    const leaving = active;
                    active = null;
                    state.finishExit = () => {
                        leaving.dispatchEvent(new Event('leavepictureinpicture'));
                        resolve();
                    };
                });
            } else {
                Object.defineProperty(proto, 'webkitPresentationMode', { get() { return active === this ? 'picture-in-picture' : 'inline'; } });
                proto.webkitSetPresentationMode = function (mode) {
                    const changed = () => this.dispatchEvent(new Event('webkitpresentationmodechanged'));
                    if (mode === 'inline') {
                        state.finishExit = () => {
                            active = null;
                            changed();
                            changed(); // The previous inline notification can arrive again before the next entry.
                        };
                        return;
                    }
                    state.opens++;
                    queueMicrotask(() => { active = this; changed(); });
                };
            }
        }, api);
        await openSettingsDrawer(page, '#user-settings-button');
        const button = page.locator('#background_pip_open');
        await page.locator('#background_pip_auto').check();
        await button.click();
        await expect.poll(() => page.evaluate(() => window.pipTest.opens)).toBe(1);
        await setHidden(page, true);
        await setHidden(page, false);
        expect(await page.evaluate(() => window.pipTest.finishExit)).toBeNull();
        await page.locator('#background_pip_auto').uncheck();
        await button.click();
        expect(await page.evaluate(() => window.pipTest.opens)).toBe(requestsBeforeExit);
        await page.evaluate(() => window.pipTest.finishExit());
        await expect.poll(() => page.evaluate(() => window.pipTest.opens)).toBe(2);
        await expect.poll(() => page.locator('video[src="/img/picture-in-picture.mp4"]').evaluate(el => el.paused)).toBe(false);
    });
}

for (const { secure, reason } of [
    { secure: true, reason: 'Picture-in-Picture is unavailable in this browser or is disabled for this site.' },
    { secure: false, reason: 'To use Picture-in-Picture, open SillyTavern over HTTPS or use localhost on the device running it.' },
]) {
    test(`keeps the PiP settings visible without a browser API (secure context: ${secure})`, async ({ page }) => {
        await page.addInitScript(isSecure => {
            Object.defineProperty(window, 'isSecureContext', { value: isSecure });
            Object.defineProperty(window, 'documentPictureInPicture', { value: undefined });
            Object.defineProperty(document, 'pictureInPictureEnabled', { value: false });
            Object.defineProperty(HTMLVideoElement.prototype, 'webkitSetPresentationMode', { value: undefined });
        }, secure);
        await openSettingsDrawer(page, '#user-settings-button');
        const controls = page.locator('[name="MiscellaneousToggles"] #background_pip_controls');
        await expect(controls).toBeVisible();
        await expect(controls.locator('#background_pip_auto')).toBeDisabled();
        await expect(controls.locator('#background_pip_generation_only')).toBeDisabled();
        await expect(controls.getByRole('button')).toBeDisabled();
        const wandItem = page.locator('#extensionsMenu [data-open-background-pip]');
        await expect(page.locator('#pip_wand_container')).toHaveCSS('display', 'none');
        await expect(wandItem).toHaveCSS('display', 'none');
        await expect(wandItem).toBeDisabled();
        const localized = await page.evaluate(async key => (await import('/scripts/i18n.js')).translate(key), reason);
        await expect(controls.getByRole('status')).toHaveText(localized);
        await expect(page.locator('video[src="/img/picture-in-picture.mp4"]')).toHaveCount(0);
    });
}

test('opens PiP from the mobile wand menu without disturbing a draft', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await page.addInitScript(() => {
        localStorage.setItem('language', 'zh-cn');
        let active = null;
        window.pipRequests = 0;
        Object.defineProperty(window, 'documentPictureInPicture', { value: undefined });
        Object.defineProperty(document, 'pictureInPictureEnabled', { value: true });
        Object.defineProperty(document, 'pictureInPictureElement', { get: () => active });
        HTMLVideoElement.prototype.requestPictureInPicture = async function () {
            window.pipRequests++;
            if (window.pipRequests === 1) throw new DOMException('Click required', 'NotAllowedError');
            active = this;
        };
    });
    await loadApp(page);
    const wand = page.locator('#extensionsMenuButton');
    const menu = page.locator('#extensionsMenu');
    const wandItem = menu.getByRole('button', { name: '画中画', exact: true });
    await expect(page.locator('#nonQRFormItems [data-open-background-pip]')).toHaveCount(0);
    await expect(menu).toBeHidden();
    await expect(page.locator('#background_pip_open')).toBeHidden();
    const input = page.locator('#send_textarea');
    await input.fill('未发送的草稿');
    await wand.click();
    await expect(menu.locator(':scope > :first-child').getByRole('button')).toHaveAccessibleName('画中画');
    await expect(wandItem).toBeInViewport();
    await wandItem.click();
    await expect(menu).toBeHidden();
    await expect(page.locator('.toast-warning')).toContainText('画中画打开失败');
    await wand.click();
    await wandItem.click();
    await expect.poll(() => page.evaluate(() => Boolean(document.pictureInPictureElement))).toBe(true);
    await expect(menu).toBeHidden();
    expect(await page.evaluate(() => window.pipRequests)).toBe(2);
    await expect(input).toHaveValue('未发送的草稿');
});

async function beginGeneration(page) {
    await page.evaluate(async () => {
        const { beginGenerationStatus } = await import('/scripts/generation-status.js');
        window.finishGeneration = beginGenerationStatus('gemini-4-neon', () => window.finishGeneration('cancelled'));
    });
}

test('generation-only PiP honors legacy settings, shows live retry details and stops the request', async ({ page }) => {
    await page.route('**/api/settings/get', async route => {
        const response = await route.fetch();
        const json = await response.json();
        const settings = JSON.parse(json.settings);
        settings.firstRun = true;
        settings.accountStorage = { ...settings.accountStorage, autoPictureInPicture: 'false' };
        json.settings = JSON.stringify(settings);
        await route.fulfill({ response, json });
    });
    await page.addInitScript(() => {
        localStorage.setItem('language', 'zh-cn');
        const pip = {
            window: null,
            async requestWindow() {
                this.window = Object.assign(new EventTarget(), {
                    document: document.implementation.createHTMLDocument(),
                    close: () => { this.window = null; },
                });
                return this.window;
            },
        };
        Object.defineProperty(window, 'documentPictureInPicture', { value: pip });
    });
    await openSettingsDrawer(page, '#user-settings-button');
    const automatic = page.locator('#background_pip_auto');
    const limited = page.locator('#background_pip_generation_only');
    await expect(automatic).not.toBeChecked();
    await expect(limited).toBeDisabled();
    await automatic.check();
    await limited.check();
    await setHidden(page, true);
    expect(await page.evaluate(() => window.documentPictureInPicture.window)).toBeNull();
    await beginGeneration(page);
    const panel = await page.evaluateHandle(() => window.documentPictureInPicture.window.document.body);
    expect(await panel.evaluate(el => el.querySelector('strong').textContent)).toBe('gemini-4-neon');
    await page.evaluate(async () => {
        const { updateGenerationRetry } = await import('/scripts/generation-status.js');
        updateGenerationRetry({ count: 2, startedAt: Date.now(), retryAt: Date.now() + 10000 });
    });
    expect(await panel.evaluate(el => el.querySelector('small').textContent)).toMatch(/HTTP 429 ×2 · \d+ 秒后重试/);
    await expect.poll(() => panel.evaluate(el => el.querySelector('time').textContent)).not.toBe('00:00');
    await panel.evaluate(el => el.querySelector('button').click());
    expect(await page.evaluate(() => window.documentPictureInPicture.window)).toBeNull();
    await setHidden(page, false);
    await page.locator('#background_pip_open').click();
    await beginGeneration(page);
    await page.evaluate(() => window.finishGeneration('completed'));
    expect(await page.evaluate(() => window.documentPictureInPicture.window.document.querySelector('[role="status"]').textContent)).toBe('回复已就绪');
    expect(await page.evaluate(() => window.documentPictureInPicture.window.document.querySelector('button').hidden)).toBe(true);
});

test('reloads a failed video, distinguishes a media error, and replaces a stale native PiP session', async ({ page }) => {
    let requests = 0;
    await page.route('**/img/picture-in-picture.mp4', route => ++requests <= 2
        ? route.fulfill({ status: 503, body: '' })
        : route.continue());
    await page.addInitScript(() => {
        localStorage.setItem('language', 'zh-cn');
        let active;
        window.openedVideos = [];
        Object.defineProperty(window, 'documentPictureInPicture', { value: undefined });
        Object.defineProperty(document, 'pictureInPictureEnabled', { value: true });
        Object.defineProperty(document, 'pictureInPictureElement', { get: () => active });
        HTMLVideoElement.prototype.requestPictureInPicture = async function () {
            if (active !== this) window.openedVideos.push(this);
            active = this;
        };
    });
    await openSettingsDrawer(page, '#user-settings-button');
    const video = page.locator('video[src="/img/picture-in-picture.mp4"]');
    await expect.poll(() => video.evaluate(el => Boolean(el.error))).toBe(true);
    const button = page.locator('#background_pip_open');
    await button.click();
    await expect(page.locator('.toast-warning')).toContainText('画中画视频加载失败');
    await button.click();
    await expect.poll(() => page.evaluate(() => window.openedVideos.length)).toBe(1);
    await setHidden(page, true);
    await video.evaluate(el => {
        el.pause();
        el.dispatchEvent(new Event('leavepictureinpicture'));
    });
    await setHidden(page, false);
    await button.click();
    await expect.poll(() => page.evaluate(() => window.openedVideos.length)).toBe(2);
    await expect(video).toHaveCount(1);
    expect(await page.evaluate(() => !window.openedVideos[0].isConnected && document.pictureInPictureElement === window.openedVideos[1])).toBe(true);
});

test('silent audio waits for generation, stops between requests and respects the system pause action', async ({ page }) => {
    await page.addInitScript(() => {
        localStorage.setItem('language', 'zh-cn');
        Object.defineProperty(navigator, 'mediaSession', { value: {
            setActionHandler(action, callback) {
                if (action === 'pause') this.pause = callback;
            },
        } });
    });
    await openSettingsDrawer(page, '#user-settings-button');
    await page.locator('#silent_audio_generation_only').check();
    await page.locator('#user-settings-button > .drawer-toggle').click();
    await page.locator('#extensionsMenuButton').click();
    const button = page.locator('#wand_silent_audio');
    const audio = page.locator('#silent_audio_player');
    const indicator = page.locator('#wand_silent_audio_status');
    await button.click();
    await expect(indicator).toHaveText('等待生成');
    await expect(audio).toHaveJSProperty('paused', true);
    await beginGeneration(page);
    await expect(indicator).toHaveText('播放中');
    await expect(audio).toHaveJSProperty('paused', false);
    await page.evaluate(() => window.finishGeneration('completed'));
    await expect(indicator).toHaveText('等待生成');
    await expect(audio).toHaveJSProperty('paused', true);
    await beginGeneration(page);
    await expect(indicator).toHaveText('播放中');
    await page.evaluate(() => navigator.mediaSession.pause());
    await expect(indicator).toHaveText('已暂停');
    await expect(button).toHaveAttribute('aria-pressed', 'false');
    await page.evaluate(() => window.finishGeneration('cancelled'));
    await beginGeneration(page);
    await expect(audio).toHaveJSProperty('paused', true);
    await expect(indicator).toHaveText('已暂停');
});

test('silent audio recovers after a failed load and an interruption, but a wand stop cancels recovery', async ({ page }) => {
    await page.route('**/sounds/silence-loop.mp3', route => route.fulfill({ status: 503, body: '' }), { times: 1 });
    await page.addInitScript(() => localStorage.setItem('language', 'zh-cn'));
    await loadApp(page);
    const wand = page.locator('#extensionsMenuButton');
    const button = page.locator('#wand_silent_audio');
    const audio = page.locator('#silent_audio_player');
    const indicator = page.locator('#wand_silent_audio_status');
    await wand.click();
    await button.click();
    await expect(indicator).toHaveText('已中断');
    await wand.click();
    await button.click();
    await expect(indicator).toHaveText('播放中');
    await audio.evaluate(el => el.pause());
    await expect(indicator).toHaveText('已中断');
    await expect(indicator).toHaveText('播放中');
    await audio.evaluate(el => el.pause());
    await expect(button).toContainText('恢复播放静音音频');
    await wand.click();
    await button.click();
    await expect(indicator).toHaveText('播放中');
    await page.clock.install();
    await audio.evaluate(el => el.pause());
    await expect(indicator).toHaveText('已中断');
    await button.evaluate(el => el.click());
    await page.clock.fastForward(1000);
    await expect(indicator).toHaveText('关闭');
    await expect(audio).toHaveJSProperty('paused', true);
});

test('silent audio retries a blocked background recovery on foreground return', async ({ page }) => {
    await page.addInitScript(() => {
        localStorage.setItem('language', 'zh-cn');
        const play = HTMLAudioElement.prototype.play;
        HTMLAudioElement.prototype.play = function () {
            if (this.id === 'silent_audio_player' && document.hidden) {
                window.backgroundPlayBlocked = true;
                return Promise.reject(new DOMException('Click required', 'NotAllowedError'));
            }
            return play.call(this);
        };
    });
    await loadApp(page);
    await page.locator('#extensionsMenuButton').click();
    await page.locator('#wand_silent_audio').click();
    const indicator = page.locator('#wand_silent_audio_status');
    await expect(indicator).toHaveText('播放中');
    await setHidden(page, true);
    await page.locator('#silent_audio_player').evaluate(el => el.pause());
    await expect.poll(() => page.evaluate(() => window.backgroundPlayBlocked)).toBe(true);
    await expect(indicator).toHaveText('已中断');
    await setHidden(page, false);
    await expect(indicator).toHaveText('播放中');
});

test('a stale discovery response cannot load the retired recovery panel', async ({ page }) => {
    const legacyRequests = [];
    page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (path.includes('/generation-recovery/') || path.startsWith('/api/backends/chat-completions/recovery')) legacyRequests.push(path);
    });
    await page.route('**/api/extensions/discover', async route => {
        const response = await route.fetch();
        const extensions = await response.json();
        await route.fulfill({ response, json: [...extensions, { name: 'generation-recovery', type: 'system' }] });
    });
    await openSettingsDrawer(page, '#extensions-settings-button');
    await expect(page.locator('#rm_extensions_block .generation-recovery-tools')).toHaveCount(0);
    await page.locator('#extensions_details').click();
    const manager = page.locator('.extensions_info');
    await expect(manager).toContainText('Regex');
    await expect(manager).not.toContainText('Generation recovery');
    expect(legacyRequests).toEqual([]);
});

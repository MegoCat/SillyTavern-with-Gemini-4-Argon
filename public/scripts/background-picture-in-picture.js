import { t } from './i18n.js';
import { stopActiveGeneration, subscribeGenerationStatus } from './generation-status.js';
import { accountStorage } from './util/AccountStorage.js';

function createStatusPanel(doc) {
    doc.title = 'SillyTavern';
    doc.body.style.cssText = `
        margin: 0; padding: 12px; box-sizing: border-box; min-height: 100vh;
        display: grid; gap: 6px; align-content: center; align-items: center;
        grid-template-columns: minmax(0, 1fr) auto;
        background: #202124; color: #f3f4f6; font: 14px system-ui, sans-serif;
    `;
    const logo = doc.createElement('img');
    logo.src = new URL('/img/logo.png', document.baseURI).href;
    logo.alt = 'SillyTavern';
    logo.style.height = '32px';
    const model = doc.createElement('strong');
    model.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    const outcome = doc.createElement('div');
    outcome.setAttribute('role', 'status');
    const elapsed = doc.createElement('time');
    elapsed.style.cssText = 'font-variant-numeric:tabular-nums;font-size:18px;';
    const retry = doc.createElement('small');
    retry.style.cssText = 'grid-column:1/-1;color:#fbd38d;';
    const stop = doc.createElement('button');
    stop.textContent = t`Stop generation`;
    stop.style.cssText = 'grid-column:1/-1;background:#5f2931;color:#fff;border:1px solid #df858d;border-radius:6px;cursor:pointer;font:inherit;padding:6px;';
    stop.addEventListener('click', () => stopActiveGeneration());
    doc.body.append(model, logo, outcome, elapsed, retry, stop);

    const labels = {
        idle: t`Waiting for generation`,
        generating: t`Generating...`,
        completed: t`Reply ready`,
        failed: t`Generation failed`,
        cancelled: t`Generation cancelled`,
        incomplete: t`Reply incomplete`,
    };
    // Keep the clock in the visible PiP window, independent of background tab throttling.
    const clock = doc.defaultView ?? window;
    let timer;
    function clearTimer() {
        clock.clearInterval(timer);
    }
    function update(status) {
        clearTimer();
        model.textContent = status.model || 'SillyTavern';
        model.title = model.textContent;
        outcome.textContent = status.retry ? t`Rate limited` : labels[status.outcome];
        stop.hidden = !status.active;
        retry.hidden = !status.retry;
        function tick() {
            const now = status.finishedAt ?? Date.now();
            const seconds = status.startedAt ? Math.max(0, Math.floor((now - status.startedAt) / 1000)) : 0;
            elapsed.textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
            if (status.retry) {
                const remaining = Math.max(0, Math.ceil((status.retry.retryAt - now) / 1000));
                retry.textContent = t`HTTP 429 ×${status.retry.count} · Retry in ${remaining}s`;
            }
        }
        tick();
        if (status.active) timer = clock.setInterval(tick, 1000);
    }
    return { update, clearTimer };
}

function waitForMetadata(video, signal) {
    return new Promise((resolve, reject) => {
        const timeout = window.setTimeout(failed, 10000);
        function cleanup() {
            window.clearTimeout(timeout);
            video.removeEventListener('loadedmetadata', ready);
            video.removeEventListener('error', failed);
            signal.removeEventListener('abort', failed);
        }
        function ready() {
            cleanup();
            resolve();
        }
        function failed() {
            cleanup();
            reject(video.error || new Error('Picture-in-Picture video unavailable'));
        }
        video.addEventListener('loadedmetadata', ready);
        video.addEventListener('error', failed);
        signal.addEventListener('abort', failed);
        if (video.error || video.networkState === video.NETWORK_NO_SOURCE) video.load();
    });
}

export function initBackgroundPictureInPicture() {
    const documentPip = window.top === window && typeof window.documentPictureInPicture?.requestWindow === 'function'
        ? window.documentPictureInPicture : undefined;
    let video = document.createElement('video');
    const standardVideo = document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function';
    if (!documentPip && !standardVideo && typeof video.webkitSetPresentationMode !== 'function') {
        const status = document.getElementById('background_pip_status');
        status.textContent = window.isSecureContext
            ? t`Picture-in-Picture is unavailable in this browser or is disabled for this site.`
            : t`To use Picture-in-Picture, open SillyTavern over HTTPS or use localhost on the device running it.`;
        status.hidden = false;
        return;
    }

    const automatic = /** @type {HTMLInputElement} */ (document.getElementById('background_pip_auto'));
    const generationOnly = /** @type {HTMLInputElement} */ (document.getElementById('background_pip_generation_only'));
    automatic.checked = accountStorage.getItem('autoPictureInPicture') !== 'false';
    automatic.disabled = false;
    generationOnly.checked = accountStorage.getItem('autoPictureInPictureGenerationOnly') === 'true';
    generationOnly.disabled = !automatic.checked;

    let generation;
    let statusPanel = null;
    let pipWindow = null;
    let opening = null;
    let videoExit = null;
    let requestedBy = null;
    let pageActive = true;
    let automaticFailure = '';
    let hintShown = false;

    if (!documentPip) prepareVideo(video);

    function prepareVideo(player) {
        // Preload a real video track so mobile browsers can enter PiP within the click handler.
        player.hidden = true;
        player.muted = true;
        player.playsInline = true;
        player.loop = true;
        player.preload = 'auto';
        player.src = '/img/picture-in-picture.mp4';
        document.body.append(player);
        player.addEventListener('leavepictureinpicture', () => {
            if (video === player) onVideoLeave();
        });
        player.addEventListener('webkitpresentationmodechanged', () => {
            if (video !== player) return;
            if (video.webkitPresentationMode !== 'picture-in-picture') onVideoLeave();
            else {
                if (opening?.waitingForVideoMode) opening = null;
                if (!requestedBy) closeWindow();
            }
        });
    }

    function releaseVideo(player) {
        player.pause();
        player.remove();
        player.removeAttribute('src');
        player.load();
    }

    function showAutomaticFailure() {
        if (automaticFailure && !document.hidden && !hintShown) {
            hintShown = true;
            toastr.info(automaticFailure);
        }
    }

    function videoIsOpen() {
        return document.pictureInPictureElement === video || video.webkitPresentationMode === 'picture-in-picture';
    }

    function finishVideoExit(exit) {
        if (videoExit !== exit) return;
        videoExit = null;
        if (requestedBy) openWindow(requestedBy);
    }

    function onVideoLeave() {
        // A late leave event can belong to the previous session on this same video element.
        if (videoIsOpen()) return;
        if (videoExit) finishVideoExit(videoExit);
        else if (!opening) {
            requestedBy = null;
            video.pause();
        }
    }

    async function closeWindow() {
        requestedBy = null;
        opening?.controller.abort();
        opening = null;
        if (documentPip) {
            const win = pipWindow;
            statusPanel?.clearTimer();
            statusPanel = null;
            pipWindow = null;
            win?.close();
            return;
        }
        video.pause();
        if (videoExit || !videoIsOpen()) return;
        const exit = {};
        videoExit = exit;
        try {
            if (document.pictureInPictureElement === video) await document.exitPictureInPicture();
            else {
                video.webkitSetPresentationMode('inline');
                // WebKit can keep reporting PiP until its presentation mode change event.
                if (videoIsOpen()) return;
            }
        } catch (error) {
            console.debug('Could not close Picture-in-Picture', error);
        }
        finishVideoExit(exit);
    }

    async function openWindow(source = 'automatic') {
        if (!pageActive || (source === 'automatic' && (!automatic.checked || (generationOnly.checked && !generation.active)))) return;
        if (source === 'manual' || !requestedBy) requestedBy = source;
        if (opening && (source === 'automatic' || !opening.waitingForVideoMode)) return;
        // Chromium can keep returning the previous window after close(). Only our live window satisfies a click.
        if (pipWindow && !pipWindow.closed) return;
        // Android can dismiss the native window while still reporting the old PiP element.
        // A fresh video gives an explicit tap a new session. Keep the old one until entry succeeds.
        const replaceVideo = source === 'manual' && standardVideo && !videoExit && videoIsOpen();
        if (!replaceVideo && videoIsOpen()) return;
        if (source === 'automatic' && (document.pictureInPictureElement || (documentPip?.window && !documentPip.window.closed))) return;
        // Once the old video has left PiP, use this click's activation even if exitPictureInPicture() is still pending.
        videoExit = null;
        const attempt = { waitingForVideoMode: false, controller: new AbortController() };
        opening = attempt;
        const player = replaceVideo ? document.createElement('video') : video;
        let loadingVideo = false;
        try {
            if (documentPip) {
                const win = await documentPip.requestWindow({ width: 320, height: 180 });
                if (opening !== attempt) {
                    if (win !== pipWindow) win.close();
                    return;
                }
                statusPanel?.clearTimer();
                pipWindow = win;
                win.addEventListener('pagehide', () => {
                    if (pipWindow === win) {
                        statusPanel?.clearTimer();
                        statusPanel = null;
                        pipWindow = null;
                        requestedBy = null;
                    }
                }, { once: true });
                statusPanel = createStatusPanel(win.document);
                statusPanel.update(generation);
            } else {
                if (replaceVideo) prepareVideo(player);
                // Hidden tabs may defer play() until PiP opens. Only the video metadata is required.
                loadingVideo = player.readyState === player.HAVE_NOTHING || Boolean(player.error);
                const metadataReady = loadingVideo && waitForMetadata(player, attempt.controller.signal);
                player.play().catch(error => console.debug('Picture-in-Picture playback', error));
                if (metadataReady) await metadataReady;
                loadingVideo = false;
                if (opening !== attempt) return;
                if (standardVideo) {
                    await player.requestPictureInPicture();
                    if (opening === attempt && replaceVideo) {
                        const previous = video;
                        video = player;
                        releaseVideo(previous);
                    }
                } else if (video.webkitSupportsPresentationMode?.('picture-in-picture') !== false) {
                    video.webkitSetPresentationMode('picture-in-picture');
                    attempt.waitingForVideoMode = !videoIsOpen();
                } else {
                    throw new Error('Video Picture-in-Picture is unavailable');
                }
                if (!requestedBy) await closeWindow();
            }
            if (opening === attempt) automaticFailure = '';
        } catch (error) {
            if (opening !== attempt) return;
            if (!documentPip) player.pause();
            console.debug('Could not open Picture-in-Picture', error);
            const mediaError = loadingVideo || player.error
                ? t`Picture-in-Picture video could not load. Check your connection and try again.` : '';
            if (requestedBy === 'manual') {
                toastr.warning(mediaError || t`Picture-in-Picture could not open. Check whether your browser allows it for this site.`);
            } else {
                automaticFailure = mediaError || t`Your browser blocked automatic Picture-in-Picture. Before switching away, open the wand menu and choose Picture-in-Picture.`;
                showAutomaticFailure();
            }
            if (!videoIsOpen()) requestedBy = null;
        } finally {
            if (replaceVideo && player !== video) releaseVideo(player);
            if (opening === attempt && !attempt.waitingForVideoMode) opening = null;
        }
    }

    function setMediaAction() {
        try {
            navigator.mediaSession?.setActionHandler('enterpictureinpicture', automatic.checked ? () => openWindow() : null);
        } catch {
            // Some browsers implement Media Session without the PiP action.
        }
    }

    if (automatic.checked) setMediaAction();
    subscribeGenerationStatus(status => {
        const wasActive = generation?.active;
        // Reopening the window after completion should show the duration, not time since the start.
        generation = status.active ? status : { ...status, finishedAt: Date.now() };
        statusPanel?.update(generation);
        if (!generationOnly.checked || !automatic.checked || wasActive === status.active) return;
        if (status.active && document.hidden) openWindow();
        if (!status.active && requestedBy === 'automatic') closeWindow();
    });
    automatic.addEventListener('change', () => {
        accountStorage.setItem('autoPictureInPicture', String(automatic.checked));
        generationOnly.disabled = !automatic.checked;
        setMediaAction();
        automaticFailure = '';
        if (!automatic.checked) closeWindow();
    });
    generationOnly.addEventListener('change', () => {
        accountStorage.setItem('autoPictureInPictureGenerationOnly', String(generationOnly.checked));
        if (generationOnly.checked && !generation.active && requestedBy === 'automatic') closeWindow();
    });
    const openButtons = /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('button[data-open-background-pip]'));
    for (const button of openButtons) {
        button.addEventListener('click', () => openWindow('manual'));
        button.disabled = false;
        button.hidden = false;
    }
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            openWindow();
        } else showAutomaticFailure();
    });
    window.addEventListener('pagehide', () => {
        pageActive = false;
        automaticFailure = '';
        closeWindow();
    });
    window.addEventListener('pageshow', () => { pageActive = true; });
}

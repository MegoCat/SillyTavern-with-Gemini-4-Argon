import { t } from './i18n.js';
import { accountStorage } from './util/AccountStorage.js';

// Chrome can deliver the media exit before its independently sampled screen-lock state.
const SCREEN_LOCK_EVENT_GRACE_MS = 2000;

function watchScreenLock(onChange, showStatus) {
    const Detector = window.IdleDetector;
    if (typeof Detector?.requestPermission !== 'function' || !window.isSecureContext || window.top !== window) return;
    const setting = /** @type {HTMLInputElement} */ (document.getElementById('background_pip_unlock'));
    document.getElementById('background_pip_unlock_control').hidden = false;
    // The permission and this choice belong to this browser on this device.
    setting.checked = localStorage.getItem('pipRestoreOnUnlock') === 'true';
    let controller;

    async function start(askPermission) {
        controller?.abort();
        controller = new AbortController();
        const { signal } = controller;
        try {
            if (askPermission && await Detector.requestPermission() !== 'granted') {
                throw new Error('Screen lock detection permission was declined');
            }
            if (signal.aborted) return;
            const detector = new Detector();
            detector.addEventListener('change', () => {
                if (detector.screenState) onChange(detector.screenState);
            }, { signal });
            await detector.start({ signal });
            if (!signal.aborted) localStorage.setItem('pipRestoreOnUnlock', 'true');
        } catch (error) {
            if (signal.aborted) return;
            controller.abort();
            setting.checked = false;
            localStorage.removeItem('pipRestoreOnUnlock');
            onChange(null);
            console.debug('Could not monitor screen lock for Picture-in-Picture', error);
            showStatus(t`Allow device activity detection in your browser to restore Picture-in-Picture while this tab is in the background.`);
        }
    }

    setting.addEventListener('change', () => {
        if (setting.checked) start(true);
        else {
            controller?.abort();
            localStorage.removeItem('pipRestoreOnUnlock');
            onChange(null);
        }
    });
    window.addEventListener('pagehide', () => controller?.abort());
    window.addEventListener('pageshow', event => {
        if (event.persisted && setting.checked) start(false);
    });
    if (setting.checked) start(false);
}

export function initBackgroundPictureInPicture() {
    const documentPip = window.top === window && typeof window.documentPictureInPicture?.requestWindow === 'function'
        ? window.documentPictureInPicture : undefined;
    let video = document.createElement('video');
    const standardVideo = document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function';
    const status = document.getElementById('background_pip_status');
    function showStatus(message) {
        status.textContent = message;
        status.hidden = false;
    }
    if (!documentPip && !standardVideo && typeof video.webkitSetPresentationMode !== 'function') {
        showStatus(window.isSecureContext
            ? t`Picture-in-Picture is unavailable in this browser or is disabled for this site.`
            : t`To use Picture-in-Picture, open SillyTavern over HTTPS or use localhost on the device running it.`);
        return;
    }

    const automatic = /** @type {HTMLInputElement} */ (document.getElementById('background_pip_auto'));
    automatic.checked = accountStorage.getItem('autoPictureInPicture') !== 'false';
    automatic.disabled = false;

    let pipWindow = null;
    let opening = null;
    let videoExit = null;
    let requestedBy = null;
    let pageActive = true;
    let automaticBlocked = false;
    let hintShown = false;
    let screenLocked = false;
    let returnSession = null;

    let metadataReady;
    let nextVideo = null;
    if (!documentPip) {
        metadataReady = prepareVideo(video);
        document.body.append(video);
    }

    function prepareVideo(player) {
        const ready = new Promise(resolve => {
            player.addEventListener('loadedmetadata', resolve, { once: true });
            player.addEventListener('error', resolve, { once: true });
            player.addEventListener('abort', resolve, { once: true });
        });
        player.hidden = true;
        player.muted = true;
        player.playsInline = true;
        player.loop = true;
        player.preload = 'metadata';
        player.src = '/img/picture-in-picture.mp4';
        player.addEventListener('leavepictureinpicture', () => {
            if (player === video) onVideoLeave();
        });
        player.addEventListener('webkitpresentationmodechanged', () => {
            if (player !== video) return;
            if (player.webkitPresentationMode !== 'picture-in-picture') onVideoLeave();
            else {
                if (opening?.waitingForVideoMode) opening = null;
                if (!requestedBy) closeWindow();
            }
        });
        return ready;
    }

    function usePreparedVideo(exitPrevious = false) {
        const previous = video;
        video = nextVideo.player;
        metadataReady = nextVideo.ready;
        nextVideo = null;
        if (exitPrevious && document.pictureInPictureElement === previous) {
            document.exitPictureInPicture().catch(error => console.debug('Could not close previous Picture-in-Picture', error));
        }
        if (video.isConnected) previous.remove();
        else previous.replaceWith(video);
        previous.pause();
        previous.removeAttribute('src');
        previous.load();
    }

    function prepareNextVideo() {
        const player = document.createElement('video');
        nextVideo = { player, ready: prepareVideo(player) };
    }

    function replaceVideo() {
        const exitPrevious = !videoExit;
        opening = null;
        videoExit = null;
        usePreparedVideo(exitPrevious);
    }

    function videoIsOpen() {
        return document.pictureInPictureElement === video || video.webkitPresentationMode === 'picture-in-picture';
    }

    function pipIsOpen() {
        return (pipWindow && !pipWindow.closed) || videoIsOpen();
    }

    function rememberSession() {
        if (!returnSession && requestedBy && !videoExit && pipIsOpen()) {
            returnSession = { window: pipWindow, suspended: false, leftAt: null, stalePlayer: false, retryOnTap: false, toast: null };
        }
    }

    function forgetSession() {
        const previous = returnSession;
        returnSession = null;
        if (previous?.toast) toastr.clear(previous.toast, { force: true });
    }

    function offerRestore() {
        const session = returnSession;
        if (!session || session.toast || document.hidden || !pageActive) return;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'menu_button';
        button.textContent = t`Restore Picture-in-Picture`;
        button.addEventListener('click', () => {
            if (returnSession === session) openWindow('manual');
        });
        session.toast = toastr.info($(button), undefined, {
            escapeHtml: false, closeButton: true, timeOut: 0, extendedTimeOut: 0,
            onHidden: () => { if (returnSession === session) returnSession = null; },
        });
    }

    function noteWindowLeft() {
        if (!returnSession) return;
        if (document.hidden || screenLocked || !pageActive || returnSession.suspended) returnSession.leftAt = performance.now();
        else forgetSession();
    }

    function rememberSuspension() {
        rememberSession();
        if (!returnSession) return;
        if (returnSession.leftAt === null || (screenLocked && performance.now() - returnSession.leftAt < SCREEN_LOCK_EVENT_GRACE_MS)) {
            returnSession.suspended = true;
        }
    }

    function restoreSession() {
        const session = returnSession;
        if (!session || !pageActive || screenLocked || opening || (document.hidden && !session.suspended)) return;
        if ((document.pictureInPictureElement && document.pictureInPictureElement !== video)
            || (documentPip?.window && !documentPip.window.closed && documentPip.window !== session.window)) {
            forgetSession();
            return;
        }
        // A close from the PiP controls has the same event as a system dismissal.
        // Without a lock or freeze signal, let the user choose whether to reopen it.
        if (session.retryOnTap || (session.leftAt !== null && !session.suspended)) {
            offerRestore();
            return;
        }
        // Android Chrome can still report the old player after removing the native window.
        // Keep it alive until the browser accepts a replacement, even if re-entry needs a tap.
        if (videoIsOpen() && nextVideo && (session.suspended || session.stalePlayer || video.paused)) {
            openWindow('restore', nextVideo);
        } else if (pipIsOpen()) {
            if (videoIsOpen() && video.paused) video.play().catch(error => console.debug('Picture-in-Picture playback', error));
            forgetSession();
            if (document.hidden) rememberSession();
        } else {
            openWindow('restore');
        }
    }

    function finishVideoExit(exit) {
        if (videoExit !== exit) return;
        videoExit = null;
        if (requestedBy) openWindow(requestedBy);
    }

    function onVideoLeave() {
        // A late leave event can belong to the previous session on this same video element.
        if (videoIsOpen()) {
            if (!opening && returnSession && document.hidden) returnSession.stalePlayer = true;
            return;
        }
        if (videoExit) finishVideoExit(videoExit);
        else if (!opening) {
            noteWindowLeft();
            requestedBy = null;
            status.hidden = true;
            video.pause();
            if (nextVideo) replaceVideo();
        }
    }

    async function closeWindow(keepSession = false) {
        if (!keepSession) forgetSession();
        requestedBy = null;
        opening = null;
        status.hidden = true;
        if (documentPip) {
            const win = pipWindow;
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

    async function openWindow(source = 'automatic', replacement = null) {
        if (!pageActive || (screenLocked && source !== 'manual') || (source === 'automatic' && !automatic.checked)) return;
        const restoring = source === 'restore' ? returnSession : null;
        if (source === 'restore' && !restoring) return;
        if (source === 'manual') {
            forgetSession();
            if (documentPip && (opening || pipWindow)) closeWindow();
            // Chrome can keep the old player as its PiP element after Android has dismissed the activity.
            // Requesting PiP for that same element only returns the old session.
            if (nextVideo) replaceVideo();
            showStatus(t`Requesting Picture-in-Picture. If no window appears, tap again to retry.`);
        }
        if (source === 'manual' || !requestedBy) requestedBy = source;
        if (opening && (source === 'automatic' || !opening.waitingForVideoMode)) return;
        // Chromium can keep returning the previous window after close(). Only our live window satisfies a click.
        if (!replacement && pipIsOpen()) {
            if (source === 'manual' && !videoExit) showStatus(t`The browser accepted the Picture-in-Picture request.`);
            return;
        }
        if (source === 'automatic' && (document.pictureInPictureElement?.isConnected || (documentPip?.window && !documentPip.window.closed))) return;
        // Once the old video has left PiP, use this click's activation even if exitPictureInPicture() is still pending.
        videoExit = null;
        const attempt = { waitingForVideoMode: false, replacement };
        opening = attempt;
        try {
            if (documentPip) {
                const win = await documentPip.requestWindow({ width: 320, height: 180 });
                if (opening !== attempt) {
                    if (win !== pipWindow) win.close();
                    return;
                }
                pipWindow = win;
                win.addEventListener('pagehide', () => {
                    if (pipWindow === win) {
                        noteWindowLeft();
                        pipWindow = null;
                        requestedBy = null;
                        status.hidden = true;
                    }
                }, { once: true });
                const doc = win.document;
                doc.title = 'SillyTavern';
                doc.body.style.cssText = 'margin: 0; height: 100vh; display: grid; place-items: center; background: #202124';
                const logo = doc.createElement('img');
                logo.src = new URL('/img/logo.png', document.baseURI).href;
                logo.alt = 'SillyTavern';
                logo.style.height = '62vh';
                doc.body.append(logo);
            } else {
                const player = replacement?.player ?? video;
                if (replacement) video.after(player);
                if (standardVideo && !nextVideo) {
                    // Keep one paused player with metadata ready for the next tap's user activation.
                    prepareNextVideo();
                }
                // Hidden tabs may defer play() until PiP opens. Only the video metadata is required.
                player.play().catch(error => console.debug('Picture-in-Picture playback', error));
                if (player.readyState === player.HAVE_NOTHING) await (replacement?.ready ?? metadataReady);
                if (opening !== attempt) return;
                if (standardVideo) {
                    await player.requestPictureInPicture();
                    if (replacement && opening === attempt && nextVideo === replacement) {
                        usePreparedVideo();
                        prepareNextVideo();
                    }
                    if (player !== video) {
                        if (document.pictureInPictureElement === player) await document.exitPictureInPicture();
                        return;
                    }
                } else if (video.webkitSupportsPresentationMode?.('picture-in-picture') !== false) {
                    video.webkitSetPresentationMode('picture-in-picture');
                    attempt.waitingForVideoMode = !videoIsOpen();
                } else {
                    throw new Error('Video Picture-in-Picture is unavailable');
                }
                if (!requestedBy) await closeWindow();
            }
            if (opening === attempt) {
                forgetSession();
                if (screenLocked) rememberSuspension();
                else if (document.hidden) rememberSession();
                automaticBlocked = false;
                if (source === 'manual') showStatus(t`The browser accepted the Picture-in-Picture request.`);
            }
        } catch (error) {
            if (opening !== attempt) return;
            if (!replacement && !documentPip) video.pause();
            console.debug('Could not open Picture-in-Picture', error);
            if (restoring && returnSession === restoring) {
                restoring.retryOnTap = true;
                offerRestore();
            } else if (requestedBy === 'manual') {
                const message = t`Picture-in-Picture could not open. Check whether your browser allows it for this site.`;
                showStatus(message);
                if (!status.getClientRects().length) toastr.warning(message);
            } else {
                automaticBlocked = true;
            }
            if (!replacement || !videoIsOpen()) requestedBy = null;
        } finally {
            if (opening === attempt && !attempt.waitingForVideoMode) opening = null;
            if (replacement && replacement.player !== video && opening?.replacement !== replacement) {
                replacement.player.pause();
                replacement.player.remove();
            }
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
    automatic.addEventListener('change', () => {
        accountStorage.setItem('autoPictureInPicture', String(automatic.checked));
        setMediaAction();
        automaticBlocked = false;
        if (!automatic.checked) closeWindow();
    });
    const openButtons = /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('button[data-open-background-pip]'));
    for (const button of openButtons) {
        button.addEventListener('click', () => openWindow('manual'));
        button.disabled = false;
        button.hidden = false;
    }
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            rememberSession();
            openWindow();
            return;
        }
        restoreSession();
        if (automaticBlocked && !hintShown) {
            hintShown = true;
            toastr.info(t`Your browser blocked automatic Picture-in-Picture. Before switching away, open the wand menu and choose Picture-in-Picture.`);
        }
    });
    document.addEventListener('freeze', rememberSuspension);
    document.addEventListener('resume', restoreSession);
    window.addEventListener('focus', restoreSession);
    window.addEventListener('pagehide', event => {
        if (event.persisted) rememberSuspension();
        pageActive = false;
        automaticBlocked = false;
        closeWindow(event.persisted);
    });
    window.addEventListener('pageshow', event => {
        pageActive = true;
        if (event.persisted) restoreSession();
    });
    watchScreenLock(state => {
        if (state === null) {
            screenLocked = false;
            forgetSession();
            return;
        }
        const locked = state === 'locked';
        if (screenLocked === locked) return;
        screenLocked = locked;
        if (locked) rememberSuspension();
        else restoreSession();
    }, showStatus);
}

import { configWrite, configRead } from './config.js';
import { cdnAction } from './ui/cdnUI.js';
import { enablePip } from './features/pictureInPicture.js';
import { installPlaybackRecovery } from './features/playbackRecovery.js';
import modernUI, { optionShow, aboutShow } from './ui/settings.js';
import { speedSettings } from './ui/speedUI.js';
import { showToast, buttonItem, showModal, QrCodeRenderer, overlayPanelItemListRenderer, overlayMessageRenderer } from './ui/ytUI.js';
import checkForUpdates from './features/updater.js';
import { t } from 'i18next';
import { requestNextAndNavigateChannel, getFeedbackPanelTokens, sendFeedbackToken } from './utils/innerTubeCalls.js';
import qrcode from 'qrcode-npm';
import showGuideSettings from './ui/sidebarModification.js';

export default function resolveCommand(cmd, _) {
    // resolveCommand function is pretty OP, it can do from opening modals, changing client settings and way more.
    // Because the client might change, we should find it first.

    for (const key in window._yttv) {
        if (window._yttv[key] && window._yttv[key].instance && window._yttv[key].instance.resolveCommand) {
            return window._yttv[key].instance.resolveCommand(cmd, _);
        }
    }
}

export function findFunction(funcName) {
    for (const key in window._yttv) {
        if (window._yttv[key] && window._yttv[key][funcName] && typeof window._yttv[key][funcName] === 'function') {
            return window._yttv[key][funcName];
        }
    }
}

let cancelPlaybackRecovery;

// Patch resolveCommand to be able to change TizenTube settings
export function patchResolveCommand() {
    if (window.__legacyDirect && parent.__legacyTLS?.switchServer && !cancelPlaybackRecovery) {
        cancelPlaybackRecovery = installPlaybackRecovery(switchCdnServer);
    }
    for (const key in window._yttv) {
        if (window._yttv[key] && window._yttv[key].instance && window._yttv[key].instance.resolveCommand) {

            const ogResolve = window._yttv[key].instance.resolveCommand;
            window._yttv[key].instance.resolveCommand = function (cmd, _) {
                if (cmd.setClientSettingEndpoint) {
                    const nativeSettings = [];
                    let language = null;
                    for (const setting of cmd.setClientSettingEndpoint.settingDatas) {
                        const key = setting.clientSettingEnum.item;
                        if (!key.includes('_')) {
                            const valName = Object.keys(setting).find(key => key.includes('Value'));
                            const value = valName === 'intValue' ? Number(setting[valName]) : setting[valName];
                            if (valName === 'arrayValue') {
                                const array = configRead(key).slice();
                                const index = array.indexOf(value);
                                if (index < 0) array.push(value); else array.splice(index, 1);
                                configWrite(key, array);
                            } else configWrite(key, value);
                        } else if (key === 'I18N_LANGUAGE') language = setting.stringValue;
                        else nativeSettings.push(setting);
                    }
                    let result = true;
                    if (nativeSettings.length) {
                        const endpoint = Object.assign({}, cmd.setClientSettingEndpoint, { settingDatas: nativeSettings });
                        result = ogResolve.call(this, Object.assign({}, cmd, { setClientSettingEndpoint: endpoint }), _);
                    }
                    if (language !== null) {
                        const date = new Date(); date.setFullYear(date.getFullYear() + 10);
                        document.cookie = `PREF=hl=${language}; expires=${date.toUTCString()};`;
                        resolveCommand({ signalAction: { signal: 'RELOAD_PAGE' } });
                    }
                    return result;
                } else if (cmd.customAction) {
                    customAction(cmd.customAction.action, cmd.customAction.parameters);
                    return true;
                } else if (cmd?.signalAction?.customAction) {
                    customAction(cmd.signalAction.customAction.action, cmd.signalAction.customAction.parameters);
                    return true;
                } else if (cmd?.showEngagementPanelEndpoint?.customAction) {
                    customAction(cmd.showEngagementPanelEndpoint.customAction.action, cmd.showEngagementPanelEndpoint.customAction.parameters);
                    return true;
                } else if (cmd?.playlistEditEndpoint?.customAction) {
                    customAction(cmd.playlistEditEndpoint.customAction.action, cmd.playlistEditEndpoint.customAction.parameters);
                    return true;
                } else if (cmd?.openPopupAction?.uniqueId === 'playback-settings') {
                    // Patch the playback settings popup to use TizenTube speed settings
                    const items = cmd.openPopupAction.popup.overlaySectionRenderer.overlay.overlayTwoPanelRenderer.actionPanel.overlayPanelRenderer.content.overlayPanelItemListRenderer.items;
                    for (const item of items) {
                        const iconType = item?.compactLinkRenderer?.icon?.iconType;
                        if (iconType === 'SLOW_MOTION_VIDEO' || iconType === 'SPEEDOMETER') {
                            item.compactLinkRenderer.subtitle && (item.compactLinkRenderer.subtitle.simpleText = t('player.withTizenTube'));
                            item.compactLinkRenderer.serviceEndpoint = {
                                clickTrackingParams: "null",
                                signalAction: {
                                    customAction: {
                                        action: 'TT_SPEED_SETTINGS_SHOW',
                                        parameters: []
                                    }
                                }
                            };
                        }
                    }

                    if (window.__legacyDirect && typeof parent !== 'undefined' && parent && parent.__legacyTLS &&
                        typeof parent.__legacyTLS.switchServer === 'function') {
                        const cdn = parent.__legacyTLS.summary().cdnLabel;
                        items.splice(2, 0,
                            buttonItem(
                                {
                                    title: t('player.switchServer.button'),
                                    subtitle: cdn ? t('legacyNetwork.playerCDN', { cdn }) : undefined
                                },
                                { icon: 'REPLAY' }, [
                                {
                                    signalAction: {
                                        signal: 'POPUP_BACK'
                                    }
                                },
                                {
                                    customAction: {
                                        action: 'TT_SWITCH_SERVER'
                                    }
                                }
                            ])
                        );
                    }

                    cmd.openPopupAction.popup.overlaySectionRenderer.overlay.overlayTwoPanelRenderer.actionPanel.overlayPanelRenderer.content.overlayPanelItemListRenderer.items.splice(2, 0,
                        buttonItem(
                            { title: t('player.miniPlayer') },
                            { icon: 'CLEAR_COOKIES' }, [
                            {
                                customAction: {
                                    action: 'ENTER_MP'
                                }
                            }
                        ])
                    );

                    cmd.openPopupAction.popup.overlaySectionRenderer.overlay.overlayTwoPanelRenderer.actionPanel.overlayPanelRenderer.content.overlayPanelItemListRenderer.items.splice(3, 0,
                        buttonItem(
                            { title: t('player.share.button') },
                            { icon: 'OPEN_IN_NEW' }, [
                            {
                                customAction: {
                                    action: 'SHARE'
                                }
                            }
                        ])
                    );

                    cmd.openPopupAction.popup.overlaySectionRenderer.overlay.overlayTwoPanelRenderer.actionPanel.overlayPanelRenderer.content.overlayPanelItemListRenderer.items.splice(3, 0,
                        buttonItem(
                            { title: t('player.screenOff') },
                            { icon: 'EYE_OFF' }, [
                            {
                                customAction: {
                                    action: 'SCREEN_OFF'
                                }
                            }
                        ])
                    );

                    if (window.h5vcc && window.h5vcc.tizentube && window.h5vcc.tizentube.HasSystemFeature &&
                        window.h5vcc.tizentube.HasSystemFeature('android.software.picture_in_picture')) {
                        cmd.openPopupAction.popup.overlaySectionRenderer.overlay.overlayTwoPanelRenderer.actionPanel.overlayPanelRenderer.content.overlayPanelItemListRenderer.items.splice(3, 0,
                            buttonItem(
                                { title: t('player.pictureInPicture') },
                                { icon: 'TV' }, [
                                {
                                    customAction: {
                                        action: 'ENTER_PIP'
                                    }
                                },
                                {
                                    signalAction: {
                                        signal: 'POPUP_BACK'
                                    }
                                }
                            ])
                        );
                    }
                } else if (cmd?.watchEndpoint?.videoId) {
                    window.isPipPlaying = false;
                    const ytlrPlayerContainer = document.querySelector('ytlr-player-container');
                    ytlrPlayerContainer?.style.removeProperty('z-index');
                }

                if (cmd.customAction) return window._yttv[key].instance.resolveCommand(cmd, _);

                if (cmd.commandExecutorCommand && cmd.commandExecutorCommand.commands) {
                    for (const command of cmd.commandExecutorCommand.commands) {
                        if (command.customAction) {
                            customAction(command.customAction.action, command.customAction.parameters);
                        } else if (command.signalAction?.customAction) {
                            customAction(command.signalAction.customAction.action, command.signalAction.customAction.parameters);
                        } else if (command.showEngagementPanelEndpoint?.customAction) {
                            customAction(command.showEngagementPanelEndpoint.customAction.action, command.showEngagementPanelEndpoint.customAction.parameters);
                        } else if (command.playlistEditEndpoint?.customAction) {
                            customAction(command.playlistEditEndpoint.customAction.action, command.playlistEditEndpoint.customAction.parameters);
                        } else {
                            window._yttv[key].instance.resolveCommand(command, _);
                        }
                    }
                    return true;
                }

                if (cmd?.requestAccountSelectorCommand
                    && cmd.requestAccountSelectorCommand?.identityActionContext?.eventTrigger === 'ACCOUNT_EVENT_TRIGGER_ON_EXIT') {
                    if (!configRead('enableWhosWatchingMenuOnAppExit')) {
                        ogResolve.call(this, {
                            signalAction: {
                                signal: 'EXIT_APP'
                            }
                        });
                        return false;
                    }
                }

                return ogResolve.call(this, cmd, _);
            }
        }
    }
}

function customAction(action, parameters) {
    if (/^CDN_(SHOW|ENTRY|DELETE|CLEAR|CLEAR_CONFIRM)$/.test(action)) return cdnAction(action, parameters);
    switch (action) {
        case 'SETTINGS_UPDATE':
            modernUI(true, parameters);
            break;
        case 'OPTIONS_SHOW':
            optionShow(parameters, parameters.update);
            break;
        case 'SKIP':
            const kE = document.createEvent('Event');
            kE.initEvent('keydown', true, true);
            kE.keyCode = 27;
            kE.which = 27;
            document.dispatchEvent(kE);

            const skipPlayer = window.__legacyDirect ? document.querySelector('.html5-video-player') : null;
            if (skipPlayer && typeof skipPlayer.seekTo === 'function') {
                skipPlayer.seekTo(parameters.time, true);
            } else {
                const skipVideo = document.querySelector('video');
                if (skipVideo) skipVideo.currentTime = parameters.time;
            }
            break;
        case 'TT_SETTINGS_SHOW':
            modernUI();
            break;
        case 'TT_ABOUT_SHOW':
            aboutShow();
            break;
        case 'TT_SPEED_SETTINGS_SHOW':
            speedSettings();
            break;
        case 'TT_SWITCH_SERVER':
            cancelPlaybackRecovery?.();
            switchCdnServer();
            break;
        case 'UPDATE_REMIND_LATER':
            configWrite('dontCheckUpdateUntil', parameters);
            break;
        case 'UPDATE_DOWNLOAD':
            window.h5vcc.tizentube.InstallAppFromURL(parameters);
            showToast(t('settings.options.updater.downloading.title'), t('settings.options.updater.downloading.subtitle'));
            break;
        case 'SET_PLAYER_SPEED':
            const speed = Number(parameters);
            const speedVideo = document.querySelector('video');
            if (speedVideo && Number.isFinite(speed) && speed > 0) speedVideo.playbackRate = speed;
            break;
        case 'ENTER_MP':
            enablePip();
            break;
        case 'ENTER_PIP':
            window.h5vcc.tizentube.EnterPIP();
            break;
        case 'SHOW_TOAST':
            showToast('TizenTube', parameters);
            break;
        case 'ADD_TO_QUEUE':
            window.queuedVideos.add(parameters);
            showToast('TizenTube', t('toasts.videoAddedToQueue'));
            break;
        case 'CLEAR_QUEUE':
            window.queuedVideos.clear();
            showToast('TizenTube', t('toasts.videoQueueCleared'));
            break;
        case 'CHECK_FOR_UPDATES':
            checkForUpdates(true);
            break;
        case 'GO_TO_CHANNEL':
            requestNextAndNavigateChannel(parameters);
            break;
        case 'NOT_INTERESTED':
            markFeedback(parameters, 0, true);
            break;
        case 'DONT_RECOMMEND_CHANNEL':
            markFeedback(parameters, 1, false);
            break;
        case 'FEEDBACK_REASON':
            sendFeedbackToken(parameters.token)
                .then(() => {
                    resolveCommand({
                        signalAction: {
                            signal: 'POPUP_BACK'
                        }
                    });
                    showToast('TizenTube', t('toasts.feedbackSent'));
                })
                .catch(err => console.error('TizenTube: failed to send feedback:', err));
            break;
        case 'SHARE':
            const videoPlayer = document.querySelector('.html5-video-player');
            const videoData = videoPlayer?.getVideoData?.();
            const videoId = videoData?.video_id;
            if (!videoId) break;
            const shareUrl = `https://www.youtube.com/watch?v=${videoId}`;

            const qr = qrcode.qrcode(6, 'H');
            qr.addData(shareUrl);
            qr.make();

            const qrDataImgTag = qr.createImgTag(8, 8);
            const qrDataUrl = qrDataImgTag.match(/src="([^"]+)"/)[1];

            showModal({
                title: t('player.share.title'),
            }, overlayPanelItemListRenderer([
                overlayMessageRenderer(t('player.share.qrCodeScanMessage')),
                QrCodeRenderer(qrDataUrl)
            ]), 'tt-share-modal');
            break;
        case 'SHOW_GUIDE_BUTTONS':
            showGuideSettings('SHOW_GUIDE_BUTTONS', parameters);
            break;
        case 'RELOAD_GUIDE_OPTIONS':
            showGuideSettings(parameters.settingType, true);
            break;
        case 'MOVE_GUIDE_BUTTON':
            showGuideSettings('MOVE_GUIDE_BUTTON', parameters);
            break;
        case 'SHOW_GUIDE_SETTINGS':
            showGuideSettings(parameters);
            break;
        case 'ADD_OR_REMOVE_CHANNEL_TO_SIDEBAR':
            const sortedSidebarContents = configRead('sidebarContentsOrder');

            if (sortedSidebarContents.find(item => item.browseId === parameters.browseId)) {
                sortedSidebarContents.splice(sortedSidebarContents.findIndex(item => item.browseId === parameters.browseId), 1);
            } else {
                sortedSidebarContents.push({
                    browseId: parameters.browseId,
                    title: parameters.title,
                });
            }
            configWrite('sidebarContentsOrder', sortedSidebarContents);
            showToast(t('toasts.sidebarContentsUpdated.title'), t('toasts.sidebarContentsUpdated.subtitle'));
            break;
        case 'SCREEN_OFF':
            if (window.screenTurnedOffAt) break;
            const savedDisplays = [];
            for (const child of document.body.children) {
                const tag = child.tagName.toLowerCase();
                if (tag === 'script' || tag === 'svg' || tag === 'style') continue;
                savedDisplays.push({
                    el: child,
                    display: child.style.getPropertyValue('display'),
                    priority: child.style.getPropertyPriority('display')
                });
                child.style.setProperty('display', 'none', 'important');
            }
            window.__ttScreenOffSaved = savedDisplays;
            window.screenTurnedOffAt = Date.now();
            break;
    }
}

// YouTube moved the "Not interested" / "Don't recommend channel" feedback tokens
// out of the long press menu into an engagement panel (see getFeedbackPanel in
// adblock.js). Fetch the panel first, then send the feedback with the token it
// returns (token 0 = "Not interested", token 1 = "Don't recommend channel").
// If YouTube asks for a dismissal reason, present the reasons in a modal and send
// the selected one (see FEEDBACK_REASON).
async function markFeedback(parameters, tokenIndex, showReasons) {
    try {
        const tokens = await getFeedbackPanelTokens(parameters.panelId, parameters.params);
        const token = tokens[tokenIndex];
        if (!token) return;

        const response = await sendFeedbackToken(token);
        if (!showReasons) return;

        const dismissal = response?.feedbackResponses?.[0]?.followUpDialog?.dismissalFollowUpRenderer;
        const reasons = dismissal?.reasons;
        if (!Array.isArray(reasons) || !reasons.length) return;

        const buttons = reasons.map((reason) => buttonItem(
            { title: extractText(reason.title) },
            null,
            [
                {
                    signalAction: {
                        signal: 'POPUP_BACK'
                    }
                },
                {
                    customAction: {
                        action: 'FEEDBACK_REASON',
                        parameters: { token: reason.token }
                    }
                }
            ]
        ));
        showModal(extractText(dismissal.dismissalReasonsPrompt), overlayPanelItemListRenderer(buttons), 'tt-feedback-reasons');
    } catch (err) {
        console.error('TizenTube: failed to mark feedback:', err);
    }
}

function extractText(text) {
    if (!text) return '';
    if (text.simpleText) return text.simpleText;
    if (text.content) return text.content;
    if (Array.isArray(text.runs)) return text.runs.map((run) => run?.text ?? '').join('');
    return String(text);
}

function findPlayerService() {
    if (!window._yttv) return null;
    for (const key in window._yttv) {
        const entry = window._yttv[key];
        if (entry && entry.mappings && typeof entry.mappings.get === 'function') {
            const svc = entry.mappings.get('PlayerService');
            if (svc) return svc;
        }
    }
    return null;
}

function reloadCurrentVideo(videoId, startTime, wasPaused, isLive) {
    const video = document.querySelector('video');
    const playerService = findPlayerService();
    const loadedConfig = playerService?.loadedPlaybackConfig;
    const targetId = videoId || loadedConfig?.watchEndpoint?.videoId;
    if (!targetId) return false;
    let started = false;
    if (loadedConfig?.watchEndpoint && typeof playerService.loadVideo === 'function') {
        const watchEndpoint = Object.assign({}, loadedConfig.watchEndpoint);
        if (!isLive && startTime > 0) watchEndpoint.startTimeSeconds = startTime;
        else delete watchEndpoint.startTimeSeconds;
        const nextConfig = Object.assign({}, loadedConfig, { watchEndpoint });
        playerService.loadVideo(nextConfig);
        started = true;
    }
    if (!started) {
        const html5Player = document.querySelector('.html5-video-player');
        if (html5Player && typeof html5Player.loadVideoById === 'function') {
            html5Player.loadVideoById(isLive ? { videoId: targetId } : { videoId: targetId, startSeconds: startTime });
            started = true;
        }
    }
    if (!started) {
        const watchEndpoint = { videoId: targetId };
        if (!isLive && startTime > 0) watchEndpoint.startTimeSeconds = startTime;
        resolveCommand({ watchEndpoint });
        started = true;
    }
    if (started && wasPaused && video) {
        let settled = false;
        let recheckTimer = null;
        const armedAt = Date.now();
        const cleanup = () => {
            if (settled) return;
            settled = true;
            clearTimeout(pauseTimer);
            clearTimeout(recheckTimer);
            video.removeEventListener('playing', onPlaying);
            document.removeEventListener('keydown', onUserKey, true);
        };
        const onUserKey = () => { cleanup(); };
        const pauseNow = () => {
            const currentId = document.querySelector('.html5-video-player')?.getVideoData?.()?.video_id;
            if (currentId && currentId !== targetId) return false;
            try {
                const p = document.querySelector('.html5-video-player');
                if (p && typeof p.pauseVideo === 'function') p.pauseVideo();
                else video.pause();
                return true;
            } catch (_) { return false; }
        };
        const onPlaying = () => {
            if (Date.now() - armedAt < 250) return;
            pauseNow();
            clearTimeout(recheckTimer);
            recheckTimer = setTimeout(() => {
                if (settled) return;
                if (!video.paused) pauseNow();
                cleanup();
            }, 350);
        };
        const pauseTimer = setTimeout(cleanup, 12000);
        document.addEventListener('keydown', onUserKey, true);
        video.addEventListener('playing', onPlaying);
    }
    return started;
}

function switchCdnServer(stall) {
    if (!window.__legacyDirect || typeof parent === 'undefined' || !parent || !parent.__legacyTLS ||
        typeof parent.__legacyTLS.switchServer !== 'function') return;
    const video = document.querySelector('video');
    const html5Player = document.querySelector('.html5-video-player');
    const videoData = html5Player?.getVideoData?.();
    const videoId = videoData?.video_id;
    if (stall) {
        const loadedId = findPlayerService()?.loadedPlaybackConfig?.watchEndpoint?.videoId;
        if (videoId !== stall.videoId || (loadedId && loadedId !== videoId)) return;
    }
    const isLive = !!(videoData?.isLive || (video && video.duration === Infinity));
    const rawTime = stall?.position ?? html5Player?.getCurrentTime?.() ?? video?.currentTime;
    const currentTime = Number.isFinite(rawTime) && rawTime > 0 ? Math.floor(rawTime) : 0;
    const playerState = html5Player && typeof html5Player.getPlayerState === 'function' ? html5Player.getPlayerState() : null;
    const wasPaused = stall ? false : (playerState !== null ? playerState === 2 : !!(video && video.paused && video.readyState >= 2));
    const mode = !stall ? 'manual' : stall.attempt === 1 ? 'recovery' : 'refresh';
    const result = parent.__legacyTLS.switchServer(mode);
    const backup = result?.action === 'backup';
    const reloaded = (!backup || !result.switchedInFlight) && reloadCurrentVideo(videoId, currentTime, wasPaused, isLive);
    showToast(t('player.switchServer.button'), t(backup ? 'player.switchServer.switchingBackup' : 'player.switchServer.requestingOther'));
    return { action: backup ? 'backup' : 'refresh', reloaded };
}

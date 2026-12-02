import { configChangeEmitter, configRead } from '../config.js';

configChangeEmitter.addEventListener('configChange', (event) => {
    const { key, value } = event.detail;
    if (key === 'enableWhoIsWatchingMenu' || key === 'permanentlyEnableWhoIsWatchingMenu') {
        disableWhosWatching(key === 'enableWhoIsWatchingMenu' ? value : configRead('enableWhoIsWatchingMenu'));
    }
});

let interval = null;

function disableWhosWatching(value) {
    if (interval) {
        clearInterval(interval);
        interval = null;
    }
    let LeanbackRecurringActions;
    try {
        const storedActions = localStorage['yt.leanback.default::recurring_actions'];
        if (!storedActions) return;
        LeanbackRecurringActions = JSON.parse(storedActions);
    } catch (error) {
        return;
    }
    if (!LeanbackRecurringActions || !LeanbackRecurringActions.data || !LeanbackRecurringActions.data.data) return;
    const shouldPermanentlyEnable = configRead('permanentlyEnableWhoIsWatchingMenu');
    const date = new Date();
    function saveActions() {
        try {
            localStorage['yt.leanback.default::recurring_actions'] = JSON.stringify(LeanbackRecurringActions);
        } catch (_) {}
    }
    if (!value) {
        // Setting it after 7 days should be enough, as it'll get executed every time the app launches.
        date.setDate(date.getDate() + 7);
        LeanbackRecurringActions.data.data["startup-screen-account-selector-with-guest"] && 
            (LeanbackRecurringActions.data.data["startup-screen-account-selector-with-guest"].lastFired = date.getTime());
        LeanbackRecurringActions.data.data.whos_watching_fullscreen_zero_accounts &&
            (LeanbackRecurringActions.data.data.whos_watching_fullscreen_zero_accounts.lastFired = date.getTime());
        LeanbackRecurringActions.data.data["startup-screen-signed-out-welcome-back"] && 
            (LeanbackRecurringActions.data.data["startup-screen-signed-out-welcome-back"].lastFired = date.getTime());
        saveActions();
    } else {
        // Do nothing if the last fired action is less than 2 hours ago.
        if (date.getTime() - LeanbackRecurringActions.data.data["startup-screen-account-selector-with-guest"]?.lastFired > 0 && date.getTime() - LeanbackRecurringActions.data.data["startup-screen-account-selector-with-guest"]?.lastFired < 2 * 60 * 60 * 1000
        && !shouldPermanentlyEnable) {
            return;
        }
        function setActions() {
            LeanbackRecurringActions.data.data["startup-screen-account-selector-with-guest"] && 
                (LeanbackRecurringActions.data.data["startup-screen-account-selector-with-guest"].lastFired = date.getTime());
            LeanbackRecurringActions.data.data.whos_watching_fullscreen_zero_accounts &&
            (LeanbackRecurringActions.data.data.whos_watching_fullscreen_zero_accounts.lastFired = date.getTime());
            LeanbackRecurringActions.data.data["startup-screen-signed-out-welcome-back"] &&
                (LeanbackRecurringActions.data.data["startup-screen-signed-out-welcome-back"].lastFired = date.getTime());
            saveActions();
        }
        setActions();
        if (shouldPermanentlyEnable) {
            date.setDate(date.getDate() - 7);
            setActions();
            interval = setInterval(setActions, 60 * 1000);
        }
    }
}

disableWhosWatching(configRead('enableWhoIsWatchingMenu'));

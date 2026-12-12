import { SettingActionRenderer, SettingsCategory } from './ytUI.js';
import { t } from 'i18next';
import { version } from '../../legacy/package.json';

function PatchSettings(settingsObject) {
    const iconUrl = (window.__legacyDirect && typeof parent !== 'undefined' && parent && parent.__legacyTLS && typeof parent.__legacyTLS.proxyUrl === 'function')
        ? parent.__legacyTLS.proxyUrl('https://www.gstatic.com/ytlr/img/parent_code.png')
        : 'https://www.gstatic.com/ytlr/img/parent_code.png';

    const tizentubeOpenAction = SettingActionRenderer(
        t('settings.ttSettings.title'),
        'tizentube_open_action',
        {
            customAction: {
                action: 'TT_SETTINGS_SHOW',
                parameters: []
            }
        },
        t('settings.ttSettings.summary'),
        iconUrl
    );

    const items = [tizentubeOpenAction];
    if (window.__legacyDirect) {
        items.unshift(SettingActionRenderer(
            t('about.title'),
            'tizentube_about_action',
            {
                customAction: {
                    action: 'TT_ABOUT_SHOW',
                    parameters: []
                }
            },
            'TizenTube-old-tizen v' + version + ' · ' + t('about.description'),
            iconUrl
        ));
    }

    const tizenTubeCategory = SettingsCategory(
        'tizentube_category',
        items
    );
    // Add it as the first item in the settings object
    settingsObject.items.unshift(tizenTubeCategory);

}

export {
    PatchSettings
}
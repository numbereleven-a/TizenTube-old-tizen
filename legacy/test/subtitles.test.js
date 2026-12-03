'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
test('Subtitle language uses selected UI language and works without Intl.Locale',()=>{
    const source=fs.readFileSync(path.join(__dirname,'../../mods/features/moreSubtitles.js'),'utf8');
    const text=source.slice(source.indexOf('const LANGUAGE_CODES'),source.indexOf('let isPatched')).replace(/^export /gm,'');
    const window={yt:{config_:{HL:'ru-RU'}}};const api=vm.runInNewContext(text+'\n({country:getCountryLanguage,user:getUserLanguage});',{
        window,navigator:{language:'en-US'},Intl:{},getUserCountryCode:()=> 'DE',languages:{language:{standard:{long:{ru:'Russian',de:'German',en:'English'}}}},console:{warn(){}}
    });
    assert.equal(api.country('RU').code,'ru');assert.equal(api.country('DE').code,'de');assert.equal(api.user().code,'ru');
    window.yt.config_.HL='unknown';assert.equal(api.user().code,'de');assert.equal(api.country('ZZ'),null);
});

test('Subtitle localization retries until resolveCommand is registered in _yttv', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../mods/features/moreSubtitles.js'), 'utf8')
        .replace(/^import .*$/gm, '')
        .replace(/^export /gm, '');
    const timers = [];
    const window = { _yttv: { early: {} } };
    const ctx = {
        window, navigator: { language: 'ru-RU' }, Intl: {}, configRead: () => true, languages: { language: { standard: { long: { ru: 'Russian' } } }, region: { long: {} } },
        document: { readyState: 'complete', querySelector: () => ({}), addEventListener() {} },
        console: { log() {}, warn() {}, error() {} },
        setTimeout(fn) { timers.push(fn); return timers.length; }, clearTimeout() {}
    };
    vm.runInNewContext(source, ctx);
    assert.equal(timers.length, 1, 'Should schedule retry when _yttv exists without resolveCommand');
    let patched = false;
    window._yttv.app = { instance: { resolveCommand() { patched = true; } } };
    timers.shift()();
    assert.equal(window._yttv.app.instance.resolveCommand.isPatchedBySubtitleLocalization, true);
    window._yttv.app.instance.resolveCommand({});
    assert.equal(patched, true);
});

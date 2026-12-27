"""Run from project root with Python Playwright and Chrome. Uses disposable data only."""
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile
from playwright.sync_api import sync_playwright
import sys

apk = Path(sys.argv[1]) if len(sys.argv) > 1 else next(Path('dist').glob('*.apk'))
with ZipFile(apk) as package:
    html = package.read('assets/public/index.html')
key = 'hydrovocab.progress.v2'
origin = 'https://localhost/'
errors = []

def serve(route):
    if route.request.url == origin:
        route.fulfill(content_type='text/html; charset=utf-8', body=html)
    else:
        route.abort()

with TemporaryDirectory() as profile, sync_playwright() as pw:
    expected = None
    for stage in ['first', 'restart', 'without mirror', 'without database', 'final restart']:
        ctx = pw.chromium.launch_persistent_context(profile, channel='chrome',
            viewport={'width': 360, 'height': 740}, has_touch=True, is_mobile=True,
            service_workers='block')
        try:
            ctx.route('**/*', serve)
            ctx.set_offline(True)
            page = ctx.pages[0]
            page.on('pageerror', lambda e: errors.append(str(e)))
            page.set_default_timeout(8000)
            # Exercise the synchronous listener handle injected into Android WebViews.
            page.add_init_script('''window.Capacitor = {
              getPlatform: () => 'android', isNativePlatform: () => true,
              isPluginAvailable: name => name === 'App',
              Plugins: {App: {
                getInfo: async () => ({version:'2.0.0'}),
                addListener(name, callback) {
                  window.testBack = callback;
                  return { remove: async () => {} };
                }
              }}
            };''')
            page.goto(origin)
            def tap(selector):
                page.locator(selector + ':visible').first.tap()
            def progress():
                return page.evaluate('key => JSON.parse(localStorage.getItem(key)).progress', key)
            page.locator('[data-nav=library]:visible').first.wait_for()
            page.locator('[data-mode=en-zh]:visible').first.wait_for()
            assert page.evaluate("typeof window.testBack === 'function'")
            assert page.evaluate('HYDROVOCAB_DATA.items.length') == 174
            if expected is None:
                tap('[data-mode=en-zh]')
                tap('[data-action=reveal]')
                tap('[data-rate=known]')
                expected = progress()
                assert len(expected['history']) == 1
            else:
                page.wait_for_function('k => JSON.parse(localStorage.getItem(k))?.progress.history.length === 1', arg=key)
                assert progress() == expected, stage
            assert not errors, errors
            page.wait_for_function("""async k => {
                const db = await new Promise((resolve,reject) => {
                    const r = indexedDB.open('hydrovocab');
                    r.onsuccess = () => resolve(r.result);
                    r.onerror = () => reject(r.error);
                });
                try {
                    if (!db.objectStoreNames.contains('archives')) return false;
                    const r = db.transaction('archives').objectStore('archives').openCursor(null,'prev');
                    return await new Promise((resolve,reject) => {
                        r.onsuccess = () => resolve(JSON.stringify(r.result?.value?.progress)
                            === JSON.stringify(JSON.parse(localStorage.getItem(k)).progress));
                        r.onerror = () => reject(r.error);
                    });
                } finally { db.close(); }
            }""", arg=key)
            if stage == 'restart':
                page.evaluate('key => localStorage.removeItem(key)', key)
            if stage == 'without mirror':
                page.goto('about:blank')
                ctx.new_cdp_session(page).send('Storage.clearDataForOrigin',
                    {'origin': origin, 'storageTypes': 'indexeddb'})
            print('PASS', stage, flush=True)
        finally:
            ctx.close()


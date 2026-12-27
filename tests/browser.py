"""Optional Chrome smoke test. Run from the project root with Playwright installed."""
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
from threading import Thread
from playwright.sync_api import sync_playwright


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
Thread(target=server.serve_forever, daemon=True).start()
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel='chrome')
    for path in ['index.html', 'HydroVocab-offline.html', 'http://127.0.0.1:%d/' % server.server_port]:
        ctx = browser.new_context(viewport={'width':390,'height':844}, has_touch=True)
        page = ctx.new_page()
        page.set_default_timeout(12000)
        errors = []
        page.on('pageerror', lambda e: (errors.append(e), print(e.stack)))
        page.on('dialog', lambda d:d.accept())
        page.goto(path if path.startswith('http') else Path(path).resolve().as_uri())
        def click(selector):
            page.locator(selector+':visible').first.tap()
        def progress():
            return page.evaluate("JSON.parse(localStorage.getItem('hydrovocab.progress.v2')).progress")
        if path.startswith('http'):
            page.wait_for_function("!!navigator.serviceWorker.controller",timeout=10000)
            ctx.set_offline(True)
            page.reload()
        assert page.evaluate('HYDROVOCAB_DATA.items.length') == 174
        if path.startswith('http'):
            page.evaluate('''() => {
              const p={schemaVersion:1,createdAt:new Date(0).toISOString(),
                updatedAt:new Date().toISOString(),items:{},history:[]};
              for(let i=0;i<4000;i++){
                const id=HYDROVOCAB_DATA.items[i%174].id, at=1700000000000+i;
                const r=p.items[id]??={seen:0,knownCount:0,unknownCount:0,fuzzyCount:0,
                  lastRating:'known',choiceMisses:0,mastery:5,streak:0};
                r.seen++; r.knownCount++; r.streak++; r.lastSeen=at;
                p.history.push({id,at,mode:'en-zh',rating:'known'});
              }
              localStorage.setItem('hydrovocab.progress.v1',JSON.stringify(p));
            }''')
            page.reload()
            assert len(progress()['history'])==4000
        click('[data-nav=library]')
        click('[data-nav=home]')
        click('[data-mode=en-zh]')
        click('[data-action=reveal]')
        click('[data-rate=known]')
        assert progress()['history'][-1]['rating']=='known'
        page.reload()
        click('[data-mode=zh-en]')
        page.keyboard.press('Space')
        assert not page.locator('[data-rate]').count()
        for i in range(20):
            click('.option')
            if page.locator('.wrong').count():
                break
            click('[data-rate=known]')
        first = progress()['history'][-1]
        assert first['firstAttemptCorrect'] is False
        page.keyboard.press('3')
        page.keyboard.press('ArrowLeft')
        text=page.locator('.correct.option .option-text').inner_text()
        click('[data-action=retry]')
        page.get_by_text(text,exact=True).first.tap()
        assert page.locator('[data-rate=known]').is_disabled()
        click('[data-rate=fuzzy]')
        p=progress()
        assert p['history'][-1]['retryCount']==1 and p['history'][-1]['rating']=='fuzzy'
        page.reload()
        click('[data-nav=progress]')
        assert '客观首次正确率' in page.locator('body').inner_text()
        with page.expect_download() as download:
            click('[data-action=export]')
        page.locator('#importFile').set_input_files(download.value.path())
        click('[data-action=confirm-import]')
        assert progress()['items']==p['items']
        click('[data-action=reset]')
        click('[data-action=confirm-reset]')
        assert not progress()['items']
        click('[data-action=snapshots]')
        click('[data-action=restore]')
        click('[data-action=overwrite]')
        assert progress()['items']==p['items']
        assert page.evaluate("JSON.parse(localStorage.getItem('hydrovocab.progress.v2.snapshots')).length")==3
        assert not errors
        print('PASS',path)
        ctx.close()
    browser.close()
server.shutdown()


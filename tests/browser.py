"""Optional Chrome smoke test. Run from the project root with Playwright installed."""
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
import json
from threading import Thread
from playwright.sync_api import sync_playwright


def click(selector):
    page.locator(selector+':visible').first.tap()
def progress():
    return page.evaluate("JSON.parse(localStorage.getItem('hydrovocab.progress.v2')).progress")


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
        page.wait_for_selector("main .hero")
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
            page.wait_for_selector('main .hero')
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
        click('[data-nav=settings]')
        click('[data-nav=progress]')
        assert '选择题首次正确率' in page.locator('body').inner_text()
        click('[data-nav=settings]')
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
    # Simulate an upgrade on a small phone. Keep every test archive in a fresh context.
    ctx = browser.new_context(viewport={'width':320,'height':720}, has_touch=True,
                              color_scheme='dark', reduced_motion='reduce')
    page = ctx.new_page()
    page.set_default_timeout(6000)
    errors = []
    page.on('pageerror', lambda e: errors.append(e))
    page.on('dialog', lambda d: d.accept())
    legacy = Path('tests/fixtures/v1.json').read_text('utf8')
    pref = 'hydrovocab.v22.personal.1.bookPreferences'
    page.add_init_script("""if (!localStorage.getItem('seeded')) {
        localStorage.setItem('seeded','1');
        localStorage.setItem('hydrovocab.progress.v1',%s);
        localStorage.setItem('%s','{');
    }""" % (json.dumps(legacy), pref))
    page.goto(Path('HydroVocab-offline.html').resolve().as_uri())
    page.wait_for_selector('main .hero')
    assert progress()['items']['hv-001']['seen'] == 6
    assert page.evaluate('k=>localStorage.getItem(k)',pref) == '{'

    def import_book(name, text, entry):
        with page.expect_file_chooser() as chooser:
            click(entry)
        chooser.value.set_files(dict(name=name+'.txt',mimeType='text/plain',buffer=text.encode()))
        page.locator('dialog input[name=title]').fill(name)
        page.locator('dialog input[name=high_frequency]').check()
        click('dialog button[type=submit]')
        page.wait_for_selector('dialog',state='detached')

    def switch_to(slot):
        click('[data-nav=settings]')
        page.select_option('#local-slot',str(slot))
        click('[data-action=switch-slot]')
        page.locator('.hero').filter(has_text='档案 '+str(slot)+' ·').wait_for()

    click('[data-nav=settings]')
    import_book('甲词书','hydroxyz 测试词','[data-action=import-book]')
    click('[data-nav=library]')
    page.locator('.vc-focus h2').filter(has_text='甲词书').wait_for()
    click('[data-vc=filter][data-book=high_frequency]')
    click('[data-vc=study]')
    click('[data-action=reveal]')
    click('[data-rate=known]')
    first = progress()['items']['wk:hydroxyz']
    assert first['fsrs']['enToZh']['nextReviewAt'] > 0
    page.reload()
    page.wait_for_selector('main .hero')
    click('[data-nav=library]')
    assert page.locator('[data-book=high_frequency]').get_attribute('aria-pressed') == 'true'
    import_book('乙词书','HYDROXYZ 另一释义','[data-vc=import]')
    page.locator('.vc-focus h2').filter(has_text='乙词书').wait_for()
    assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
    click('[data-vc=browse]')
    assert '另一释义' in page.inner_text('main') and '巩固中' in page.inner_text('main')
    assert progress()['items']['wk:hydroxyz'] == first
    slot_one = progress()
    switch_to(2)
    click('[data-nav=settings]')
    assert not page.locator('[data-sync]').count()
    click('[data-nav=library]')
    assert '甲词书' not in page.inner_text('main') and '乙词书' not in page.inner_text('main')
    import_book('独立词书','hydroxyz 测试词','[data-vc=import]')
    page.locator('.vc-focus h2').filter(has_text='独立词书').wait_for()
    click('[data-vc=study]')
    click('[data-action=reveal]')
    click('[data-rate=unknown]')
    other = page.evaluate("JSON.parse(localStorage.getItem('hv.slot.2.hydrovocab.progress.v2')).progress")
    assert list(other['items']) == ['wk:hydroxyz']
    assert other['items']['wk:hydroxyz']['selfAssessment']['known'] == 0
    assert progress() == slot_one
    click('[data-nav=library]')
    switch_to(1)
    click('[data-nav=library]')
    assert page.inner_text('.vc-focus h2') == '乙词书'
    assert '独立词书' not in page.inner_text('main')
    assert progress() == slot_one
    assert not errors, errors
    print('PASS mobile migration, corrupt preferences, shared word keys and isolated profiles')
    ctx.close()
    browser.close()
server.shutdown()


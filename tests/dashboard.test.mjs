import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createContext, Script } from 'node:vm'

const source = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  .split('<script>')[1].split('</script>')[0]
const script = new Script(source.split('(async function init()')[0])
const element = { addEventListener() {} }
const document = {
  addEventListener() {},
  getElementById: () => element,
  querySelectorAll: () => [],
}
function dashboard() {
  const ctx = createContext({ document, URL, Headers })
  script.runInContext(ctx)
  return (expression) => new Script(expression).runInContext(ctx)
}

test('关键词筛选保留原始会话边界和完整上下文，时间支持 ISO 时区', () => {
  const run = dashboard()
  const session = run(`(() => {
    DATA = [
      { consumerId: 'demo', time: '2026-12-10T02:40:00Z', content: '付款成功' },
      { consumerId: 'demo', time: '2026-12-10T10:00:00+08:00', content: '付款' },
      { consumerId: 'demo', time: '2026-12-10T10:20:00+08:00', content: '客服回复' },
    ];
    state.keyword = '付款';
    return JSON.stringify(getVisibleSessions());
  })()`)
  const sessions = JSON.parse(session)
  assert.equal(sessions.length, 1)
  const [result] = sessions
  assert.deepEqual(result.visibleMsgs.map((row) => row.content), ['付款', '付款成功'])
  assert.deepEqual(result.msgs.map((row) => row.content), ['付款', '客服回复', '付款成功'])
})

test('编辑和删除人工标注都会保留 AI 结果', () => {
  const run = dashboard()
  const result = run(`(() => {
    const ai = { result: { score: 88 } };
    const entry = editAnnotation({ ai, tags: ['待复核'], note: 'old' }, ['已质检'], 'new');
    return JSON.stringify({ entry, removed: editAnnotation(entry, [], '') });
  })()`)
  const { entry, removed } = JSON.parse(result)
  assert.equal(entry.note, 'new')
  assert.deepEqual(entry.tags, ['已质检'])
  assert.deepEqual(removed, { ai: { result: { score: 88 } } })
})

test('渲染附件时只提供需要主动打开的链接', () => {
  const run = dashboard()
  const markup = run("mediaHtml({ file: 'https://example.test/attachment' })")
  assert.match(markup, /href="https:\/\/example\.test\/attachment"/)
  assert.match(markup, /rel="noopener noreferrer"/)
  assert.doesNotMatch(markup, /<img\b/)
})

test('记录加载失败会禁用写入并保留已有快照', async () => {
  const run = dashboard()
  const stateAfterError = await run(`(async () => {
    globalThis.fetch = async () => { throw new Error('offline'); };
    toast = () => {};
    DATA = [{ consumerId: 'demo' }];
    recordsVersion = 'existing';
    const loaded = await fetchRecords();
    const saved = await saveRecords([]);
    return JSON.stringify({ loaded, saved, recordsVersion, count: DATA.length });
  })()`)
  assert.deepEqual(JSON.parse(stateAfterError), { loaded: false, saved: false, recordsVersion: '', count: 1 })
})

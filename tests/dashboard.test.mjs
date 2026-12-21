import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createContext, Script } from 'node:vm'
import { buildRecordSig } from '../lib/records.js'

const source = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  .split('<script>')[1].split('</script>')[0]
const script = new Script(source.split('(async function init()')[0])
const element = { addEventListener() {} }
const document = {
  addEventListener() {},
  getElementById: () => element,
  querySelectorAll: () => [],
}
function dashboard(overrides) {
  const ctx = createContext({ document, URL, Headers, ...overrides })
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

test('异构 JSON 保留后续行字段，并把非对象行归为脏行', () => {
  const run = dashboard()
  const result = run(`(() => {
    const records = [{ consumerId: 'demo' }, null, { consumerId: 'demo', sender: '客服', content: '后续内容' }];
    const rows = parseJsonRows({ records });
    return JSON.stringify(normalizeRowsWithMap(rows, mapColumns(rows[0]).ix));
  })()`)
  const { ok, bad } = JSON.parse(result)
  assert.equal(ok.length, 2)
  assert.equal(ok[1].content, '后续内容')
  assert.equal(ok[1].sender, '客服')
  assert.equal(bad.length, 1)
})

test('全量导出会话序号与筛选导出一致，且附加列计入汇总', () => {
  const run = dashboard()
  const result = run(`(() => {
    DATA = [
      { consumerId: 'demo-a', content: '其他', time: '2026-12-10T10:00:00+08:00' },
      { consumerId: 'demo-b', content: '退款', time: '2026-12-10T10:20:00+08:00' },
    ];
    state.keyword = '退款';
    Object.assign(EXPORT_STATE, { scope: 'all', fields: ['content'], sessionNo: true, annTags: true, format: 'json' });
    const summary = {};
    EXPORT_STATE.box = { querySelector: (selector) => selector === '#expSum' ? summary : {} };
    updateExportSummary();
    const all = buildExportRows();
    EXPORT_STATE.scope = 'filtered';
    const filtered = buildExportRows();
    return JSON.stringify({ all, filtered, summary: summary.innerHTML });
  })()`)
  const { all, filtered, summary } = JSON.parse(result)
  assert.equal(all.length, 2)
  assert.equal(filtered.length, 1)
  assert.equal(filtered[0].sessionId, all.find((record) => record.content === '退款').sessionId)
  assert.ok(all.every((record) => record.sessionId))
  assert.match(summary, /2<\/b> 行 × <b>4<\/b> 列/)
})

test('斜线日期参与时间范围筛选和每日图表', () => {
  const run = dashboard()
  const result = run(`(() => {
    DATA = [
      { consumerId: 'demo', time: '2026/12/10 10:00:00' },
      { consumerId: 'demo', time: '2026-12-10T12:00:00+08:00' },
      { consumerId: 'demo', time: '2026-12-11 10:00:00' },
    ];
    state.from = state.to = '2026-12-10';
    return JSON.stringify({ visible: getFiltered().length, byDate: aggregateByDate(DATA) });
  })()`)
  assert.deepEqual(JSON.parse(result), { visible: 2, byDate: [{ date: '2026-12-10', count: 2 }, { date: '2026-12-11', count: 1 }] })
})

test('敏感词筛选保留命中会话里的上下文，排除其它会话和仅附件命中', () => {
  const run = dashboard()
  const result = run(`(() => {
    DATA = [
      { consumerId: 'hit', content: '咨询退款', time: '2026-12-10T10:00:00+08:00' },
      { consumerId: 'hit', content: '我来处理', time: '2026-12-10T10:05:00+08:00' },
      { consumerId: 'other', content: '查询物流', file: 'https://example.test/退款', time: '2026-12-10T10:00:00+08:00' },
    ];
    SENSITIVE = ['退款'];
    state.sensitiveOnly = true;
    const focused = getVisibleSessions();
    const all = getVisibleSessions({sensitiveOnly:false});
    return JSON.stringify({ focused, all: all.length, highlighted: hlAll('咨询退款', '退款') });
  })()`)
  const { focused, all, highlighted } = JSON.parse(result)
  assert.equal(focused.length, 1)
  assert.deepEqual(focused[0].visibleMsgs.map((record) => record.content), ['咨询退款', '我来处理'])
  assert.equal(all, 2)
  assert.equal(highlighted, '咨询<mark class="hit">退款</mark>')
})

test('在消息原文上命中敏感词后进行 HTML 转义', () => {
  const run = dashboard()
  assert.equal(run(`SENSITIVE = ['R&D']; hlAll('R&D、其它', '')`), '<mark class="hit">R&amp;D</mark>、其它')
})

test('相同 ID 和内容在不同店铺形成不同会话与标注键，旧标注键仍有效', () => {
  const run = dashboard()
  const raw = { consumerId: 'demo', content: '退款', time: '2026-12-10T10:00:00+08:00' }
  const result = run(`(() => {
    DATA = [${JSON.stringify(raw)}, { ...${JSON.stringify(raw)}, shop:'甲店' }, { ...${JSON.stringify(raw)}, shop:'乙店' }];
    const all = getVisibleSessions().map((s) => s.shop);
    const signatures = DATA.map(sig);
    state.shop = JSON.stringify('甲店');
    const selected = getVisibleSessions().map((s) => s.shop);
    Object.assign(EXPORT_STATE,{scope:'filtered',format:'json',fields:['shop','content']});
    return JSON.stringify({all, signatures, selected, exported:buildExportRows()});
  })()`)
  const { all, signatures, selected, exported } = JSON.parse(result)
  assert.deepEqual(all.sort(), ['', '乙店', '甲店'].sort())
  assert.equal(new Set(signatures).size, 3)
  assert.equal(signatures[0], ['demo', '', '', '退款', '', raw.time].join('\u0001'))
  assert.equal(signatures[1], buildRecordSig({ ...raw, shop: '甲店' }))
  assert.deepEqual(selected, ['甲店'])
  assert.deepEqual(exported, [{ shop: '甲店', content: '退款' }])
})

test('周报只数当周指定店铺的人工确认，跨问题去重已关联会话', () => {
  const run = dashboard()
  const output = run(`(() => {
    const review=(decision,shop,sessions,category,reviewedAt=new Date(2026,11,10,12).toISOString()) => ({
      decision, scope:{kind:'shop',shop}, sessions, category, reviewedAt
    });
    return JSON.stringify(summarizeQualityWeek([
      review('confirmed','甲店',['a','b'],'承诺未兑现'),
      review('confirmed','甲店',['a'],'承诺未兑现'),
      review('confirmed','甲店',[],'其他'),
      review('rejected','甲店',['c'],'其他'),
      review('confirmed','乙店',['d'],'其他'),
      review('confirmed','甲店',['e'],'其他',new Date(2026,11,14,0).toISOString()),
    ], '2026-12-07','甲店'));
  })()`)
  assert.deepEqual(JSON.parse(output), { confirmed:3, sessions:2, unlinked:1, categories:[['承诺未兑现',2],['其他',1]] })
})

test('周报按店去重检查和涉及会话，规则效果用全部已复核状态作分母', () => {
  const run = dashboard()
  const result=run(`(() => {
    const thisWeek=new Date(2026,11,10,12).toISOString();
    const previous=new Date(2026,11,3,12).toISOString();
    const rules='回复超时或未回复';
    const review=(decision,shop,sessions,time=thisWeek)=>({decision,scope:{kind:'shop',shop},
      sessions,category:rules,confirmedAt:time,reviewedAt:time});
    const reviews={one:review('confirmed','甲店',['session-a']),two:review('rejected','甲店',[]),
      old:review('confirmed','乙店',['session-b'],previous)};
    const run={source:'offline',finishedAt:thisWeek,coverage:[{key:'session-a',shop:'甲店'}],
      candidates:[{id:'one',category:rules,shop:'甲店'},{id:'two',category:rules,shop:'甲店'},
        {id:'pending',category:rules,shop:'甲店'}]};
    return JSON.stringify(weeklyQualityTables(reviews,[run,run],'2026-12-07','甲店'));
  })()`)
  const {shops,rules}=JSON.parse(result)
  assert.deepEqual(shops,[['甲店',1,1,1,1,'+1','回复超时或未回复'],['乙店','—','—',0,0,-1,'—']])
  assert.deepEqual(rules,[['回复超时或未回复',3,2,1,1,0,'50.0%']])
})

test('脏行下载保护公式样式文本并正确转义表头', () => {
  let downloaded
  const anchor = { click() {}, remove() {} }
  const run = dashboard({
    document:{ ...document,createElement:()=>anchor,body:{ appendChild() {} } },
    Blob: class { constructor(parts) { downloaded = parts.join('') } },
    URL:{ createObjectURL:()=>'' },
    setTimeout() {},
  })
  run('downloadBadRows({rows:[["列,名","=5"]],bad:[{raw:["=5","带,逗号"]}]})')
  assert.equal(downloaded, '\uFEFF"列,名",\'=5\r\n\'=5,"带,逗号"')
})

test('长会话每页最多渲染 200 条，证据能直接跳到后续页', () => {
  const timeline = { innerHTML:'',querySelectorAll:()=>[] }
  const run = dashboard({document:{ ...document,getElementById:(id)=>id==='timeline'?timeline:element }})
  run('DATA=Array.from({length:450},(_,i)=>({consumerId:"demo",content:"第 "+i+" 条",sender:"客服",time:new Date(Date.UTC(2026,11,10,10,0,i)).toISOString()})); renderTimeline()')
  assert.equal((timeline.innerHTML.match(/class="ann-btn/g)||[]).length,200)
  assert.match(timeline.innerHTML,/第 199 条/)
  assert.doesNotMatch(timeline.innerHTML,/第 200 条/)
  run('state.sessionId=getAllSessions()[0].id; renderTimeline(DATA[421])')
  assert.equal((timeline.innerHTML.match(/class="ann-btn/g)||[]).length,50)
  assert.match(timeline.innerHTML,/第 421 条/)
  assert.match(timeline.innerHTML,/上一页消息/)
})

test('周报历史缺少关联与覆盖字段时显示未知，旧周无覆盖时不推算环比',()=>{
  const run=dashboard()
  const result=run(`weeklyQualityTables({a:{decision:'confirmed',category:'服务态度',confirmedAt:'2026-12-08T10:00',scope:{kind:'shop',shop:'甲'}}},
    [{finishedAt:'2026-12-08T10:00',candidates:[{shop:'甲',id:'a'}]}],'2026-12-07',null)`)
  assert.deepEqual(Array.from(result.shops[0]),['甲','—',0,1,'—','—','服务态度'])
})

test('质检按店铺、客服与复核状态筛选并保留原证据序号', () => {
  const run = dashboard()
  run(`const findings = [
    {shop:'甲',agent:'王'}, {shop:'乙',agent:'王',decision:'confirmed'},
    {shop:'乙',agent:'张'}, {shop:'乙',agent:'王'}
  ], person = {shop:'乙',name:'王'}`)
  assert.equal(run("qualityIndices(findings,findings,person,'pending').join()"), '3')
  assert.equal(run("qualityIndices(findings,findings,person,'confirmed').join()"), '1')
  assert.equal(run("qualityIndices(findings,[],null,'').join()"), '0,1,2,3')
})

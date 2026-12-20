/**
 * P0.2 解析与脏行隔离测试。
 *
 * 被测代码就是 public/index.html 里 `<parse-core>` 标记之间的纯函数——
 * 抽取而不是复制，避免测试与实现漂移。
 *
 * 运行：node --test tests/parse.test.mjs
 */
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const HTML = join(HERE, '..', 'public', 'index.html')

function loadParseCore() {
  const html = readFileSync(HTML, 'utf8')
  const open = html.indexOf('// <parse-core>')
  const close = html.indexOf('// </parse-core>')
  assert.ok(open !== -1 && close > open, 'public/index.html 缺少 <parse-core> 标记')
  const block = html.slice(open, close)
  const factory = new Function(
    block + '\nreturn { parseCSV, mapColumns, normalizeRowsWithMap, normalizeRows, FIELD_LABELS, REQUIRED_FIELDS, csvCell, csvSafe, compileSensitive, matchSensitive, countSensitive, aggregateByDate, aggregateByDateFilled, sortedDates, aggregateBySender, aggregateByType }',
  )
  return factory()
}

const core = loadParseCore()

test('标准表头：全部字段可自动识别', () => {
  const rows = core.parseCSV('店铺,消费者账号,消费者ID,发送方,消息类型,消息内容,文件,发送时间\nA店,小明,1001,客服,文本,你好,,2026-01-01 10:00:00')
  const { ix } = core.mapColumns(rows[0])
  for (const [field, index] of Object.entries(ix)) {
    assert.notEqual(index, -1, `${field} 应被识别`)
  }
})

test('非标准中文列名：客户编号/发言者/聊天内容 可识别', () => {
  const rows = core.parseCSV('客户编号,昵称,发言者,消息类别,聊天内容,图片,消息时间\n1001,小明,客服A,文本,你好,,2026-01-01 10:00:00')
  const { ix } = core.mapColumns(rows[0])
  assert.equal(ix.consumerId, 0)
  assert.equal(ix.sender, 2)
  assert.equal(ix.content, 4)
})

test('脏行被隔离并给出原因，不阻断有效行', () => {
  const csv = [
    '消费者ID,发送方,消息内容,发送时间',
    '1001,客,你好,2026-01-01 10:00:00',
    ',客,缺ID的行,2026-01-01 10:01:00',
    '1002,客,在吗,2026-01-01 10:02:00',
  ].join('\n')
  const rows = core.parseCSV(csv)
  const { ix } = core.mapColumns(rows[0])
  const { ok, bad } = core.normalizeRowsWithMap(rows, ix)
  assert.equal(ok.length, 2, '有效行应为 2')
  assert.equal(bad.length, 1, '脏行应为 1')
  assert.equal(bad[0].row, 3, '脏行行号指向原始第 3 行')
  assert.match(bad[0].reason, /消费者ID/)
})

test('缺少必填列时 normalizeRows 抛错并提示可选别名', () => {
  const rows = core.parseCSV('昵称,内容\n小明,你好')
  assert.throws(() => core.normalizeRows(rows), /消费者ID/)
})

test('手动指定列映射可救回无法自动识别的表头', () => {
  const rows = core.parseCSV('A,B,C\n2001,客服X,测试内容')
  const { ix } = core.mapColumns(rows[0])
  assert.equal(ix.consumerId, -1, '自动识别应失败')
  const manual = core.normalizeRowsWithMap(rows, { ...ix, consumerId: 0, sender: 1, content: 2 })
  assert.equal(manual.ok.length, 1)
  assert.equal(manual.ok[0].consumerId, '2001')
})

test('CSV 引号内的逗号与转义引号被正确保留', () => {
  const csv = '消费者ID,发送方,消息内容,发送时间\n1001,客,"含,逗号的,内容",2026-01-01\n1002,客,"含""引号""的内容",2026-01-02'
  const rows = core.parseCSV(csv)
  const { ix } = core.mapColumns(rows[0])
  const { ok } = core.normalizeRowsWithMap(rows, ix)
  assert.equal(ok[0].content, '含,逗号的,内容')
  assert.equal(ok[1].content, '含"引号"的内容')
})

test('BOM 被剥离且不影响首列识别', () => {
  const rows = core.parseCSV('\uFEFF消费者ID,发送方,消息内容,发送时间\n1001,客,hi,2026-01-01')
  assert.equal(rows[0][0], '消费者ID')
  assert.equal(core.mapColumns(rows[0]).ix.consumerId, 0)
})

/* ── P1.1 导出 ── */

test('CSV 单元格：普通值不加引号', () => {
  assert.equal(core.csvCell('普通内容'), '普通内容')
  assert.equal(core.csvCell(''), '')
  assert.equal(core.csvCell(null), '')
})

test('CSV 单元格：含逗号/引号/换行时正确转义', () => {
  assert.equal(core.csvCell('含,逗号'), '"含,逗号"')
  assert.equal(core.csvCell('含"引号'), '"含""引号"')
  assert.equal(core.csvCell('含\n换行'), '"含\n换行"')
  assert.equal(core.csvCell('含\r回车'), '"含\r回车"')
})

test('CSV 公式注入防护：危险前缀加单引号', () => {
  for (const risky of ['=SUM(A1)', '+1', '-1', '@cmd', '\tX']) {
    assert.equal(core.csvSafe(risky), `'${risky}`, `${JSON.stringify(risky)} 应被前缀保护`)
  }
})

test('CSV 公式注入防护：普通文本不被改写', () => {
  assert.equal(core.csvSafe('你好'), '你好')
  assert.equal(core.csvSafe('正常文本'), '正常文本')
  assert.equal(core.csvSafe('1001'), '1001')
  assert.equal(core.csvSafe(null), '')
})

test('导出往返：转义后的 CSV 能被本插件重新正确解析', () => {
  // 导出的转义必须与导入的解析互为逆运算，否则"导出再导入"会错列
  const tricky = ['含,逗号', '含"引号"', '含\n换行的多行内容', '普通']
  const line = tricky.map(core.csvCell).join(',')
  // 构造一行 CSV：首列消费者ID + 这些内容
  const rows = core.parseCSV('消费者ID,内容\n' + '1001,' + line)
  assert.equal(rows[1][0], '1001')
  assert.equal(rows[1][1], '含,逗号')
  assert.equal(rows[1][2], '含"引号"')
  assert.equal(rows[1][3], '含\n换行的多行内容')
  assert.equal(rows[1][4], '普通')
})

/* ── P1.3 敏感词 ── */

test('敏感词：空值/空白/重复被忽略', () => {
  const compiled = core.compileSensitive(['', '  ', '退款', '退款', null])
  assert.equal(compiled.length, 1)
  assert.equal(compiled[0].word, '退款')
})

test('敏感词：字面量匹配，忽略大小写', () => {
  const compiled = core.compileSensitive(['退款', 'Refund'])
  assert.deepEqual(core.matchSensitive('我要退款', compiled), ['退款'])
  assert.deepEqual(core.matchSensitive('please REFUND me', compiled), ['Refund'])
  assert.deepEqual(core.matchSensitive('无关内容', compiled), [])
})

test('敏感词：正则元字符按字面量处理，不会被当语法', () => {
  // 若未正确转义，( 会导致 RegExp 抛错或误匹配
  const compiled = core.compileSensitive(['a(b', '1+1', 'x.y'])
  assert.equal(compiled.length, 3, '含元字符的词也应成功编译')
  assert.deepEqual(core.matchSensitive('calc a(b here', compiled), ['a(b'])
  assert.deepEqual(core.matchSensitive('told 1+1 = 2', compiled), ['1+1'])
  // x.y 不应匹配 xay（点号按字面量）
  assert.deepEqual(core.matchSensitive('xay', compiled), [])
  assert.deepEqual(core.matchSensitive('x.y', compiled), ['x.y'])
})

test('敏感词：* 通配符匹配任意长度', () => {
  const compiled = core.compileSensitive(['退款*'])
  assert.deepEqual(core.matchSensitive('我要退款了', compiled), ['退款*'])
  assert.deepEqual(core.matchSensitive('申请退款流程说明', compiled), ['退款*'])
  assert.deepEqual(core.matchSensitive('无关', compiled), [])
})

test('敏感词：多词同时命中全部返回', () => {
  const compiled = core.compileSensitive(['退款', '投诉'])
  assert.deepEqual(core.matchSensitive('我要退款并投诉你们', compiled), ['退款', '投诉'])
})

test('敏感词统计：次数与消息数分开计', () => {
  const compiled = core.compileSensitive(['退款'])
  const rows = [
    { content: '退款退款退款' },   // 1 条消息（同词只计 1 次匹配/消息）
    { content: '我要退款' },        // 1 条消息
    { content: '无关' },
  ]
  const st = core.countSensitive(rows, compiled)
  assert.equal(st.totalMsgs, 2, '2 条消息命中')
  assert.equal(st.byWord.get('退款'), 2, '按消息计次')
  assert.equal(st.totalHits, 2)
})

test('敏感词统计：同时扫描 file 字段', () => {
  const compiled = core.compileSensitive(['可疑文件'])
  const st = core.countSensitive([{ content: '', file: 'https://x/可疑文件.png' }], compiled)
  assert.equal(st.totalMsgs, 1)
})

test('敏感词：空词表不产生高亮也不报错', () => {
  const compiled = core.compileSensitive([])
  assert.equal(compiled.length, 0)
  assert.deepEqual(core.matchSensitive('任意文本', compiled), [])
  const st = core.countSensitive([{ content: '任意文本' }], compiled)
  assert.equal(st.totalHits, 0)
})

/* ── P2.1 统计聚合 ── */

test('按日期聚合：同日多条合并计数', () => {
  const rows = [
    { time: '2026-01-01 10:00:00' },
    { time: '2026-01-01 11:00:00' },
    { time: '2026-01-02 09:00:00' },
  ]
  assert.deepEqual(core.aggregateByDate(rows), [
    { date: '2026-01-01', count: 2 },
    { date: '2026-01-02', count: 1 },
  ])
})

test('按日期聚合：跳过无效/缺失时间', () => {
  const rows = [{ time: '' }, { time: '无时间' }, { time: '2026-01-01 10:00:00' }]
  assert.deepEqual(core.aggregateByDate(rows), [{ date: '2026-01-01', count: 1 }])
})

test('按日期聚合：结果按日期升序', () => {
  const rows = [{ time: '2026-03-05' }, { time: '2026-03-01' }, { time: '2026-03-03' }]
  assert.deepEqual(core.aggregateByDate(rows).map(d => d.date), ['2026-03-01', '2026-03-03', '2026-03-05'])
})

test('补齐日期：缺失日期补 0', () => {
  const rows = [{ time: '2026-01-01' }, { time: '2026-01-03' }]
  assert.deepEqual(core.aggregateByDateFilled(rows), [
    { date: '2026-01-01', count: 1 },
    { date: '2026-01-02', count: 0 },
    { date: '2026-01-03', count: 1 },
  ])
})

test('补齐日期：超出 maxDays 只保留最近若干天', () => {
  const rows = []
  for (let i = 1; i <= 10; i++) rows.push({ time: `2026-01-${String(i).padStart(2, '0')}` })
  const out = core.aggregateByDateFilled(rows, 3)
  assert.equal(out.length, 3)
  assert.equal(out[out.length - 1].date, '2026-01-10', '应保留最近日期')
})

test('补齐日期：空输入返回空数组', () => {
  assert.deepEqual(core.aggregateByDateFilled([]), [])
})

test('sortedDates：含端点且跨月正确', () => {
  assert.deepEqual(core.sortedDates('2026-01-30', '2026-02-02'), [
    '2026-01-30', '2026-01-31', '2026-02-01', '2026-02-02',
  ])
})

test('sortedDates：起止相同时返回单日', () => {
  assert.deepEqual(core.sortedDates('2026-05-05', '2026-05-05'), ['2026-05-05'])
})

test('按发送方聚合：降序且取 Top N', () => {
  const rows = [
    { sender: 'A' }, { sender: 'A' }, { sender: 'A' },
    { sender: 'B' }, { sender: 'B' },
    { sender: 'C' },
  ]
  assert.deepEqual(core.aggregateBySender(rows, 2), [
    { name: 'A', count: 3 }, { name: 'B', count: 2 },
  ])
})

test('按发送方聚合：空发送方归入(未知)', () => {
  const out = core.aggregateBySender([{ sender: '' }, { sender: '  ' }], 5)
  assert.equal(out[0].name, '(未知)')
  assert.equal(out[0].count, 2)
})

test('按类型聚合：降序统计', () => {
  const rows = [{ type: '文本' }, { type: '文本' }, { type: '图片' }, { type: '' }]
  const out = core.aggregateByType(rows)
  assert.equal(out[0].name, '文本')
  assert.equal(out[0].count, 2)
  assert.equal(out.length, 3, '空类型应归为「未知」')
})

test('店铺列优先于默认店铺，未填写店铺的旧格式仍可导入', () => {
  const rows = core.parseCSV('店铺名称,消费者ID,消息内容\nA店,1001,甲\n,1001,乙')
  const { ix } = core.mapColumns(rows[0])
  assert.equal(ix.shop, 0)
  assert.deepEqual(core.normalizeRowsWithMap(rows, ix, ' B店 ').ok.map((row) => row.shop), ['A店', 'B店'])
  assert.deepEqual(core.normalizeRowsWithMap(rows, ix).ok.map((row) => row.shop), ['A店', undefined])
})

test('CSV 引号未闭合时停止导入，不吞掉后续回复行', () => {
  const csv = '消费者ID,发送方,消息内容\r\n1,买家,"没有闭合\r\n1,客服,已回复'
  assert.throws(() => core.parseCSV(csv), /第 2 条记录的引号未闭合/)
})

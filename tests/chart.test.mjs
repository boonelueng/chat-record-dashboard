/**
 * P2.1 图表渲染测试：从 public/index.html 的 <svg-core> 与 <parse-core>
 * 标记区间抽取纯函数（不复制实现，避免漂移）。
 *
 * 运行：node --test tests/chart.test.mjs
 */
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const HTML = join(HERE, '..', 'public', 'index.html')
const SOURCE = readFileSync(HTML, 'utf8')

/** 抽取一对标记之间的代码，并求值出指定函数。 */
function extractBetween(openMark, closeMark, names) {
  const open = SOURCE.indexOf(openMark)
  const close = SOURCE.indexOf(closeMark)
  assert.ok(open !== -1 && close > open, `缺少标记 ${openMark} / ${closeMark}`)
  const block = SOURCE.slice(open, close)
  return new Function(`${block}\nreturn { ${names.join(', ')} }`)()
}

const svg = extractBetween('// <svg-core>', '// </svg-core>', ['svgEsc', 'svgBarChart', 'svgBarH', 'svgDonut'])
const agg = extractBetween('// <parse-core>', '// </parse-core>', [
  'aggregateByDate', 'aggregateByDateFilled', 'sortedDates', 'aggregateBySender', 'aggregateByType',
])

/* ── SVG 基础 ── */

test('svgEsc 转义 XML 特殊字符', () => {
  assert.equal(svg.svgEsc('<a & b>'), '&lt;a &amp; b&gt;')
  assert.equal(svg.svgEsc('"q"'), '&quot;q&quot;')
  assert.equal(svg.svgEsc(null), '')
})

test('柱状图：产出合法 SVG 且含柱子', () => {
  const out = svg.svgBarChart([
    { date: '2026-01-01', count: 5 },
    { date: '2026-01-02', count: 9 },
  ])
  assert.ok(out.startsWith('<svg'))
  assert.ok(out.trim().endsWith('</svg>'))
  assert.ok(out.includes('viewBox='))
  assert.ok((out.match(/<rect /g) || []).length >= 2)
})

test('柱状图：空数据返回占位而不崩溃', () => {
  assert.ok(svg.svgBarChart([]).includes('暂无数据'))
})

test('柱状图：全部为 0 时不出现负高度或 NaN', () => {
  const out = svg.svgBarChart([
    { date: '2026-01-01', count: 0 },
    { date: '2026-01-02', count: 0 },
  ])
  assert.ok(!out.includes('NaN'))
  assert.ok(!out.includes('height="-'))
})

test('横向条形图：含标签且无负宽度', () => {
  const out = svg.svgBarH([{ name: '客服A', count: 12 }, { name: '买家B', count: 3 }])
  assert.ok(out.startsWith('<svg'))
  assert.ok(out.includes('<text'))
  assert.ok(!out.includes('width="-'))
  assert.ok(!out.includes('NaN'))
})

test('横向条形图：空数据返回占位', () => {
  assert.ok(svg.svgBarH([]).includes('暂无数据'))
})

test('环形图：多类型产出 path 与图例', () => {
  const out = svg.svgDonut([
    { name: '文本', count: 60 },
    { name: '图片', count: 40 },
  ])
  assert.ok(out.startsWith('<svg'))
  assert.ok(out.includes('<path'))
  assert.ok(out.includes('chart-legend'))
  assert.ok(out.includes('文本'))
})

test('环形图：单一类型占满 100% 时不产生退化 arc', () => {
  const out = svg.svgDonut([{ name: '文本', count: 100 }])
  assert.ok(!out.includes('NaN'))
  // 单类型用 circle 画环，避免 0 度/360 度 arc 退化
  assert.ok(out.includes('<circle') || out.includes('<path'))
})

test('环形图：空数据返回占位', () => {
  assert.ok(svg.svgDonut([]).includes('暂无数据'))
})

test('环形图：总数显示正确', () => {
  const out = svg.svgDonut([{ name: 'A', count: 30 }, { name: 'B', count: 70 }])
  assert.ok(out.includes('100'), '应显示总数 100')
})

/* ── 聚合（图表数据源） ── */

test('按日期聚合：合并同日、跳过无效、升序', () => {
  const out = agg.aggregateByDate([
    { time: '2026-01-02 10:00:00' },
    { time: '2026-01-01 09:00:00' },
    { time: '2026-01-01 20:00:00' },
    { time: '' },
    { time: '无时间' },
  ])
  assert.deepEqual(out, [
    { date: '2026-01-01', count: 2 },
    { date: '2026-01-02', count: 1 },
  ])
})

test('补齐日期：中间缺失补 0', () => {
  const out = agg.aggregateByDateFilled([{ time: '2026-01-01' }, { time: '2026-01-03' }])
  assert.deepEqual(out.map(d => d.count), [1, 0, 1])
})

test('补齐日期：maxDays 只保留最近若干天', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ time: `2026-01-${String(i + 1).padStart(2, '0')}` }))
  const out = agg.aggregateByDateFilled(rows, 3)
  assert.equal(out.length, 3)
  assert.equal(out[out.length - 1].date, '2026-01-10')
})

test('补齐日期：空输入返回空', () => {
  assert.deepEqual(agg.aggregateByDateFilled([]), [])
})

test('sortedDates：含端点且跨月正确', () => {
  assert.deepEqual(agg.sortedDates('2026-01-30', '2026-02-02'), [
    '2026-01-30', '2026-01-31', '2026-02-01', '2026-02-02',
  ])
})

test('按发送方聚合：降序 + Top N', () => {
  const out = agg.aggregateBySender([
    { sender: 'A' }, { sender: 'A' }, { sender: 'A' },
    { sender: 'B' }, { sender: 'B' }, { sender: 'C' },
  ], 2)
  assert.deepEqual(out, [{ name: 'A', count: 3 }, { name: 'B', count: 2 }])
})

test('按发送方聚合：空值归入(未知)', () => {
  const out = agg.aggregateBySender([{ sender: '' }, { sender: '  ' }], 5)
  assert.equal(out[0].name, '(未知)')
  assert.equal(out[0].count, 2)
})

test('按类型聚合：降序，空类型归为未知', () => {
  const out = agg.aggregateByType([{ type: '文本' }, { type: '文本' }, { type: '图片' }, { type: '' }])
  assert.equal(out[0].name, '文本')
  assert.equal(out[0].count, 2)
  assert.equal(out.length, 3)
})

/* ── 聚合与图表联动（守恒） ── */

test('所有聚合维度合计都等于原始记录数', () => {
  const rows = [
    { time: '2026-01-01', sender: 'A', type: '文本' },
    { time: '2026-01-01', sender: 'B', type: '图片' },
    { time: '2026-01-02', sender: 'A', type: '文本' },
    { time: '', sender: '', type: '' },
  ]
  const byDate = agg.aggregateByDate(rows).reduce((a, d) => a + d.count, 0)
  const bySender = agg.aggregateBySender(rows, 999).reduce((a, d) => a + d.count, 0)
  const byType = agg.aggregateByType(rows).reduce((a, d) => a + d.count, 0)
  // byDate 会跳过无合法日期的行，其余两维应守恒
  assert.equal(bySender, rows.length)
  assert.equal(byType, rows.length)
  assert.equal(byDate, 3, '无日期行被跳过')
})

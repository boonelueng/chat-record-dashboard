import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../lib/index.js'
import { buildRecordAnchor } from '../lib/records.js'

const record = { consumerId: 'demo', sender: 'buyer', content: 'hello', time: '2026-12-10T10:00:00+08:00' }
const prefix = '/dsh-chat-inspector'

async function withDashboard(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-dashboard-test-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  })

  let handle
  apply({
    inject(_services, register) {
      register({ webServer: { register: (route) => { handle = route.handler } }, effect() {} })
    },
  })

  const server = createServer(handle)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`
  return {
    data: (name) => join(home, 'dsh-chat-inspector', name),
    read: (name, init = { headers: { 'Sec-Fetch-Site': 'same-origin' } }) =>
      fetch(origin + prefix + '/' + name, init),
    write: (name, value, headers = { Origin: origin }) => fetch(origin + prefix + '/' + name, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    }),
  }
}

test('数据读取限制在本机同源页面，敏感响应禁止缓存', async (t) => {
  const app = await withDashboard(t)
  assert.equal((await app.read('health', {})).status, 200)
  assert.equal((await app.read('records', {})).status, 403)
  const response = await app.read('records')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin')
})

test('桌面转发去掉 Origin 与 Sec-Fetch-Site 后，可用仪表盘令牌读取和保存', async (t) => {
  const app = await withDashboard(t)
  const page = await app.read('', {})
  assert.equal(page.status, 200)
  assert.equal(page.headers.get('cache-control').startsWith('no-store'), true)
  const html = await page.text()
  const token = html.match(/id="dashboardToken" content="([^"]+)"/)?.[1]
  assert.ok(token && token !== '__DSH_CHAT_INSPECTOR_TOKEN__')
  const headers = { 'X-DSH-Chat-Inspector-Token': token }
  const loaded = await app.read('records', { headers })
  assert.equal(loaded.status, 200)
  const { version } = await loaded.json()
  const input = { records: [record], baseVersion: version }
  assert.equal((await app.write('records', input, {})).status, 403)
  assert.equal((await app.write('records', input, { ...headers, 'Sec-Fetch-Site': 'cross-site' })).status, 403)
  assert.equal((await app.write('records', input, headers)).status, 200)
  assert.deepEqual((await (await app.read('records', { headers })).json()).records, [record])
})

test('全量写入需要当前版本，旧窗口无法覆盖空库和新库', async (t) => {
  const app = await withDashboard(t)
  const { version: empty } = await (await app.read('records')).json()
  assert.equal((await app.write('records', { records: [record] })).status, 409)
  const inserted = await app.write('records', { records: [record], baseVersion: empty })
  assert.equal(inserted.status, 200)
  assert.equal((await app.write('records', { records: [], baseVersion: empty })).status, 409)
  const { version: first } = await inserted.json()
  const cleared = await app.write('records', { records: [], baseVersion: first })
  assert.equal(cleared.status, 200)
  assert.equal((await app.write('records', { records: [record], baseVersion: first })).status, 409)
  assert.equal((await app.write('annotations', { annotations: { message: { tags: ['review'] } } })).status, 409)
})

test('损坏的主文件拒绝普通写入，仍可恢复经过确认的备份', async (t) => {
  const app = await withDashboard(t)
  const { version } = await (await app.read('records')).json()
  const first = await app.write('records', { records: [record], baseVersion: version })
  const saved = await first.json()
  await app.write('records', { records: [{ ...record, content: 'new' }], baseVersion: saved.version })
  await writeFile(app.data('records.json'), '{broken')
  assert.equal((await app.read('records')).status, 500)
  assert.equal((await app.write('records', { records: [], baseVersion: saved.version })).status, 500)
  const { backups } = await (await app.read('backups')).json()
  const [target] = backups
  assert.equal((await app.write('restore', target)).status, 200)
  assert.deepEqual((await (await app.read('records')).json()).records, [record])
  assert.equal((await app.write('restore', target)).status, 409)
})

test('备份轮转失败时保留可读的主文件', async (t) => {
  const app = await withDashboard(t)
  const { version } = await (await app.read('records')).json()
  const first = await app.write('records', { records: [record], baseVersion: version })
  const saved = await first.json()
  await writeFile(app.data('records.json.bak-2'), JSON.stringify([record]))
  await mkdir(app.data('records.json.bak-3'))
  await writeFile(app.data('records.json.bak-3/block'), 'blocked')
  assert.equal((await app.write('records', { records: [], baseVersion: saved.version })).status, 500)
  assert.deepEqual(JSON.parse(await readFile(app.data('records.json'), 'utf8')), [record])
})

test('店铺名单可提前保存并去重，读取提供持久版本，旧窗口无法覆盖', async (t) => {
  const app = await withDashboard(t)
  const { shops, version } = await (await app.read('shops')).json()
  assert.deepEqual(shops, [])
  const response = await app.write('shops', { shops: [' 甲店 ', '乙店', '甲店', ''], baseVersion: version })
  assert.equal(response.status, 200)
  const saved = await response.json()
  assert.deepEqual(saved.shops, ['甲店', '乙店'])
  assert.deepEqual(JSON.parse(await readFile(app.data('shops.json'), 'utf8')), saved.shops)
  assert.deepEqual(await (await app.read('shops')).json(), { shops: saved.shops, version: saved.version })
  assert.equal((await app.write('shops', { shops: [], baseVersion: version })).status, 409)
  assert.equal((await (await app.read('records')).json()).count, 0)
})

test('批量归店预览不写入，确认后保留标注锚点、跳过冲突并拒绝过期预览', async (t) => {
  const app=await withDashboard(t)
  const {version: empty}=await (await app.read('records')).json()
  const legacy={...record,content:'只存在于旧记录'}
  const records=[legacy,record,{...record,shop:'甲店'}]
  const added=await (await app.write('records',{records,baseVersion:empty})).json()
  const ann=await (await app.read('annotations')).json()
  const key=encodeURIComponent(buildRecordAnchor(legacy))
  await app.write('annotations',{annotations:{[key]:{tags:['已质检'],note:'旧备注'}},baseVersion:ann.version})
  const args=new URLSearchParams({shop:'甲店',from:'2026-12-10',to:'2026-12-10'})
  const preview=await (await app.read('records/assign-shop?'+args)).json()
  assert.deepEqual({moved:preview.moved,marked:preview.marked,conflicts:preview.conflicts},{moved:1,marked:1,conflicts:1})
  assert.equal((await (await app.read('records')).json()).version,added.version)
  const input={shop:'甲店',from:'2026-12-10',to:'2026-12-10',baseVersion:preview.version}
  assert.equal((await app.write('records/assign-shop',input)).status,200)
  assert.equal((await app.write('records/assign-shop',input)).status,409)
  const {records:after}=await (await app.read('records')).json()
  assert.equal(after.length,3)
  assert.equal(after[0].shop,'甲店')
  assert.equal(buildRecordAnchor(after[0]),buildRecordAnchor(legacy))
  assert.equal(after[1].shop,undefined)
  assert.equal((await (await app.read('annotations')).json()).annotations[key].note,'旧备注')
})

test('只读消息标注并单条保存时，保留质检归档和旧窗口保护', async (t) => {
  const app = await withDashboard(t)
  const empty = await (await app.read('annotations')).json()
  const archive = { entry:{ report:'sample' } }
  const original = { '!quality-runs':archive, '!customer%01message':{ tags:['已质检'], ai:{ result:{} } } }
  assert.equal((await app.write('annotations',{ annotations:original,baseVersion:empty.version })).status,200)
  const snapshot = await (await app.read('annotations?messages=1')).json()
  assert.deepEqual(Object.keys(snapshot.annotations),['!customer%01message'])
  assert.equal(snapshot.count,2)
  const entry = { ...snapshot.annotations['!customer%01message'],note:'更新备注' }
  const updated = await app.write('annotations',{ change:{ key:'!customer%01message',entry },baseVersion:snapshot.version })
  assert.equal(updated.status,200)
  assert.equal((await app.write('annotations',{ change:{ key:'!customer%01message',entry:null },baseVersion:snapshot.version })).status,409)
  const all = await (await app.read('annotations')).json()
  assert.deepEqual(all.annotations,{ ...original,'!customer%01message':entry })
  assert.equal((await app.write('annotations',{ change:{ key:'!quality-runs',entry:null },baseVersion:all.version })).status,400)
})

test('插件仅注册本地客服质检，旧模型入口已关闭', async t => {
  const app = await withDashboard(t)
  for (const path of ['ai/status','ai/overview','settings']) assert.equal((await app.read(path)).status,404)
  const skills = []
  apply({inject([name],fn){if(name==='skills') fn({skills:{register:s=>skills.push(s.name)}})}})
  assert.deepEqual(skills,['customer-service-quality'])
})

test('店铺质检规则支持版本保护、独立保存、校验和恢复默认',async t=>{
  const app=await withDashboard(t)
  const path='quality/rules'
  const initial=await (await app.read(path+'?shop=A')).json()
  assert.equal(initial.rules.first,3)
  const input={shop:'A',baseVersion:initial.version,rules:{...initial.rules,first:4,names:['小王']}}
  assert.equal((await app.write(path,{...input,rules:{...input.rules,first:-1}})).status,400)
  assert.equal((await app.write(path,input)).status,200)
  assert.equal((await app.write(path,input)).status,409)
  const saved=await (await app.read(path+'?shop=A')).json()
  assert.deepEqual(saved.rules.names,['小王'])
  assert.equal((await (await app.read(path+'?shop=B')).json()).rules.first,3)
  assert.equal((await app.write(path,{shop:'A',rules:null,baseVersion:saved.version})).status,200)
  assert.equal((await (await app.read(path+'?shop=A')).json()).rules.first,3)
})

test('仪表盘提供客服质检和规则，移除模型设置和发送入口', async t=>{
  const app=await withDashboard(t)
  const page=await (await app.read('')).text()
  assert.equal(page.includes('客服质检'),true)
  assert.equal(page.includes('质检规则'),true)
  assert.equal(/AI 设置|分析全部记录|预览待发送内容|分析当前店铺|\/ai\//.test(page),false)
})

test('端到端本地质检在无模型服务时工作，保留历史报告，禁止跨源扫描与过期记录',async t=>{
  const app=await withDashboard(t)
  const {version}=await (await app.read('records')).json()
  const rows=[{...record,sender:'客服甲',content:'别烦我'}]
  const {version:recordsVersion}=await (await app.write('records',{baseVersion:version,records:rows})).json()
  const saved={id:'legacy',status:'completed',source:'ai',report:{summary:'历史报告',issues:[]}}
  const initial=await (await app.read('annotations')).json()
  const archive={'!quality-reports':{'["ai","all",""]':saved},note:{tags:['已质检']}}
  await app.write('annotations',{baseVersion:initial.version,annotations:archive})
  const url='quality/overview/offline'
  const input={recordsVersion,gapMinutes:30}
  assert.equal((await app.write(url,input,{})).status,403)
  assert.equal((await app.write(url,{...input,recordsVersion:'old'})).status,409)
  const first=await (await app.write(url,input)).json()
  const second=await (await app.write(url,input)).json()
  assert.deepEqual(first.reviewIds,second.reviewIds)
  assert.equal(first.findings[0].category,'服务态度')
  assert.equal((await (await app.read('quality/overview?history=1')).json()).id,'legacy')
  const current=await (await app.read('annotations')).json()
  assert.deepEqual(current.annotations.note.tags,['已质检'])
})

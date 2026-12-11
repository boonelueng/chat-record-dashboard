import { readFileSync } from 'node:fs'

const file = new URL('../skills/customer-chat-analysis/SKILL.md', import.meta.url)
const document = readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
const [, metadata, content] = /^---\n([\s\S]+?)\n---\n([\s\S]+)$/.exec(document) ?? []
const name = metadata?.match(/^name: (\S+)$/m)?.[1]
const description = metadata?.match(/^description: (.+)$/m)?.[1]
const rules = content?.split('\n## 质检分析规则\n')[1]?.trim()

if (!name || !description || !rules) throw new Error('客服聊天分析 Skill 缺少必要字段或质检分析规则。')

export const analysisRules = rules
export const analysisSkill = Object.freeze({ name, description, content: content.trim(), source: 'bundled' })

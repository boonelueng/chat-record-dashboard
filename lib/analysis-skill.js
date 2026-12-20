import { readFileSync } from 'node:fs'

const file = new URL('../skills/customer-service-quality/SKILL.md', import.meta.url)
const document = readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
const [, metadata, content] = /^---\n([\s\S]+?)\n---\n([\s\S]+)$/.exec(document) ?? []
const name = metadata?.match(/^name: (\S+)$/m)?.[1]
const description = metadata?.match(/^description: (.+)$/m)?.[1]
if (!name || !description || !content) throw new Error('质检 Skill 信息不完整')
export const analysisSkill = Object.freeze({ name, description, content: content.trim(), source: 'bundled' })

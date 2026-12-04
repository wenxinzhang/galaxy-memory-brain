/**
 * 大脑的名字由使用者起，程序里不预设任何名字。
 *
 * 存在 <vault>/.galaxy/persona.json：{ "name": "…", "named_at": "…" }。
 * 没命名时，简报和常驻规范里只说"星河大脑"，并提示使用者运行 `galaxy init` 命名；
 * 智能体不应替使用者决定名字，也不应在启动时自报某个名字。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const DEFAULT_LABEL = '星河大脑'
const file = (config) => join(config.stateDir, 'persona.json')

export function validName(name) {
  const s = typeof name === 'string' ? name.trim() : ''
  if (!s || s.length > 24) throw new Error('名字必须是 1–24 个字符')
  if (/[\r\n<>`]/.test(s)) throw new Error('名字不能包含换行或 < > ` 符号')
  return s
}

export function readPersona(config) {
  try {
    const raw = JSON.parse(readFileSync(file(config), 'utf8'))
    return raw && typeof raw.name === 'string' && raw.name.trim() ? { name: raw.name.trim(), named_at: raw.named_at || null } : null
  } catch { return null }
}

export function writePersona(config, name) {
  const persona = { name: validName(name), named_at: new Date().toISOString() }
  mkdirSync(dirname(file(config)), { recursive: true })
  writeFileSync(file(config), JSON.stringify(persona, null, 2) + '\n')
  return persona
}

/** 注入给智能体的一行身份说明。未命名时明确要求不要自拟名字。 */
export function personaLine(config) {
  const p = readPersona(config)
  if (p) return `你在这里的名字是「${p.name}」（使用者起的）。`
  return `使用者还没有给这个大脑起名字。不要自报或自拟名字；如果使用者问起，请他运行 \`galaxy init\` 来命名。`
}

export const isNamed = (config) => !!readPersona(config)
export const personaPath = file

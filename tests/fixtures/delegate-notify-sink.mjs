// 隔离的通知接收端：把收到的通知正文追加到指定文件（每条一行 JSON），不发给任何人。
import { appendFileSync } from 'node:fs'
const [out, task] = process.argv.slice(2)
let text = ''
process.stdin.on('data', (c) => { text += c })
process.stdin.on('end', () => { appendFileSync(out, JSON.stringify({ task, text }) + '\n') })
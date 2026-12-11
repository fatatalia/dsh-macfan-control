/**
 * dsh-macfan-control · 看门狗
 *
 * 独立子进程，与 dsh 主进程无共享状态，只靠心跳文件判断主进程死活。
 *   node lib/watchdog.js <pidFile> <smcfanPath>
 *
 * 主进程每 3 秒把当前时间戳写进 pidFile；这里每 5 秒检查一次，
 * 超过 STALE_MS 没更新 → 判定主进程已死（被 SIGKILL / 崩溃）→ smcfan auto → 自己退出。
 *
 * stdout/stderr 由主进程 spawn 时重定向到插件目录的 watchdog.log。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'

const STALE_MS = 20000
const CHECK_MS = 5000

const pidFile = process.argv[2]
const smcfan = process.argv[3]

if (!pidFile || !smcfan) {
  console.error('[watchdog] usage: watchdog.js <pidFile> <smcfanPath>')
  process.exit(64)
}

const startedAt = Date.now()
let released = false

function ts() {
  return new Date().toISOString()
}

function releaseAndExit(reason) {
  if (released) return
  released = true
  console.log(`[watchdog] ${ts()} ${reason} → smcfan auto`)
  try {
    const r = spawnSync(smcfan, ['auto'], { timeout: 8000, encoding: 'utf8' })
    console.log(`[watchdog] auto exit=${r.status} ${(r.stderr || '').trim()}`)
  } catch (e) {
    console.error(`[watchdog] auto 调用失败: ${e?.message || e}`)
  }
  process.exit(0)
}

function check() {
  let age = null
  try {
    const st = fs.statSync(pidFile)
    age = Date.now() - st.mtimeMs
  } catch {
    age = null
  }
  if (age === null) {
    // 心跳文件不存在：主进程可能还没写第一笔，给一个启动宽限
    if (Date.now() - startedAt > STALE_MS) releaseAndExit('心跳文件不存在')
    return
  }
  if (age > STALE_MS) releaseAndExit(`心跳已 ${age}ms 未更新`)
}

console.log(`[watchdog] ${ts()} 启动 pid=${process.pid} pidFile=${pidFile} stale=${STALE_MS}ms`)
check()
const timer = setInterval(check, CHECK_MS)

process.on('SIGTERM', () => {
  console.log(`[watchdog] ${ts()} 收到 SIGTERM，退出`)
  clearInterval(timer)
  process.exit(0)
})
process.on('SIGINT', () => {
  clearInterval(timer)
  process.exit(0)
})

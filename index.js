/**
 * dsh-macfan-control — host 半部分
 *
 * Mac mini M4 单风扇直控：温度曲线 → 目标转速 → 写 AppleSMC。
 * 出口只有 HTTP 路由（全部在 /api/dsh-macfan-control 下）：
 *   GET  /state    当前温度/转速/模式/状态 + 配置
 *   GET  /config   只取配置
 *   POST /config   保存配置（曲线/最低转速/开关），立刻生效
 *   POST /enable   开关风扇控制（{enabled:boolean}）
 *   POST /release  立即交还系统（F0Md=0）
 *
 * ⚠️ 同一个 path 在 dsh 里只能注册一次（按 path 唯一，不分 method），
 *    所以 /config 的 GET 与 POST 分支写在一个 handler 里。
 * ⚠️ export const inject 必须带 webServer，否则 dsh-client-connection 的
 *    register() 读 owner.webServer 时直接抛，整个插件加载失败。
 */
import z from '@deepseek-ai/schemastery'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { FanControl, DEFAULT_CONFIG } from './lib/control.js'

export const name = 'dsh-macfan-control'
export const inject = ['tools', 'connection', 'webServer']

export const Config = z.object({
  /** 配置文件路径，支持 ~ */
  configPath: z.string().default('~/project/dsh-macfan-control/config.json'),
  /** smcfan 可执行文件，留空则用插件目录下的 smcfan */
  smcfanPath: z.string().default(''),
  /** 轮询秒数 */
  pollSec: z.number().default(3),
})

const here = path.dirname(fileURLToPath(import.meta.url))
const expandHome = (p) => (typeof p === 'string' && p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p)
const errText = (e) => (e instanceof Error ? e.message : String(e))

export function apply(ctx, config) {
  const cfg = (key, dflt) => {
    const v = config?.[key]
    if (v && typeof v.get === 'function') {
      try { return v.get() } catch { return dflt }
    }
    return v === undefined ? dflt : v
  }

  const ts = () => {
    const d = new Date()
    const p = (n) => String(n).padStart(2, '0')
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  }
  const log = (m) => {
    console.log(`[${ts()}] [fan] ${m}`)
    try { ctx.logger?.info?.(m) } catch {}
  }

  const configPath = expandHome(cfg('configPath', '~/project/dsh-macfan-control/config.json'))
  const smcfanPath = expandHome(cfg('smcfanPath', '')) || path.join(here, 'smcfan')
  const runtimeDir = path.join(here, 'run')
  const pidFile = path.join(runtimeDir, 'fan-control.pid')
  const wdPidFile = path.join(runtimeDir, 'watchdog.pid')
  const watchdogLog = path.join(here, 'watchdog.log')
  const watchdogScript = path.join(here, 'lib', 'watchdog.js')

  fs.mkdirSync(runtimeDir, { recursive: true })

  const control = new FanControl({ smcfanPath, configPath, log })
  if (!control.loadConfig()) {
    control.applyConfigObject({ ...DEFAULT_CONFIG, pollSec: cfg('pollSec', 3) }, true)
    log(`首次运行，生成默认配置 ${configPath}`)
  }

  let touchTimer = null
  let wd = null

  // ── 心跳文件：看门狗据此判断主进程死活 ──────────────────────────────
  const touch = () => {
    try { fs.writeFileSync(pidFile, String(Date.now()), 'utf8') } catch {}
  }
  touch()
  touchTimer = setInterval(touch, 3000)
  if (touchTimer.unref) touchTimer.unref()

  // ── 启动自检：上次没交还干净（SMC 停在手动但配置是关的）→ 立刻 auto ──
  control.readInfo().then((info) => {
    if (!info) return
    if (info.mode === 1 && !control.cfg.enabled) {
      log('自检：SMC 停在手动模式但配置未启用，交还系统')
      control.release(null).catch(() => {})
    }
  }).catch(() => {})

  if (!fs.existsSync(smcfanPath)) {
    log(`找不到 smcfan：${smcfanPath}（先跑 ./build.sh）`)
  }

  // ── 看门狗 ─────────────────────────────────────────────────────────
  const killWatchdog = () => {
    try {
      const pid = Number(fs.readFileSync(wdPidFile, 'utf8').trim())
      if (pid > 0) process.kill(pid, 'SIGTERM')
    } catch {}
    if (wd && !wd.killed) {
      try { wd.kill('SIGTERM') } catch {}
    }
    try { fs.rmSync(wdPidFile, { force: true }) } catch {}
  }

  control.start()

  const startWatchdog = () => {
    try {
      killWatchdog()
    } catch {}
    try {
      const fd = fs.openSync(watchdogLog, 'a')
      wd = spawn(process.execPath, [watchdogScript, pidFile, smcfanPath], {
        stdio: ['ignore', fd, fd],
        detached: true,
      })
      wd.unref()
      fs.writeFileSync(wdPidFile, String(wd.pid || 0), 'utf8')
      try { fs.closeSync(fd) } catch {}
      log(`看门狗已启动 pid=${wd.pid}`)
    } catch (e) {
      log(`看门狗启动失败：${errText(e)}`)
    }
  }
  startWatchdog()

  ctx.on('dispose', () => {
    log('dispose：交还系统并停掉看门狗')
    if (touchTimer) clearInterval(touchTimer)
    control.stop()
    const r = control.release(null)
    r.catch(() => {})
    killWatchdog()
  })

  // ── HTTP 路由 ──────────────────────────────────────────────────────
  ctx.inject(['connection'], (c) => {
    const connection = ctx.connection ?? c.get('connection')
    const register = connection?.fetch?.register
    if (typeof register !== 'function') {
      log('connection.fetch.register 不可用，/api/dsh-macfan-control 路由未注册')
      return
    }

    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })

    const readBody = async (request) => {
      try {
        return (await request.json()) ?? {}
      } catch {
        return null
      }
    }

    /* 状态快照 + 配置（GET） */
    try {
      register({
        path: '/api/dsh-macfan-control/state',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: () => json({ ok: true, ...control.snapshot() }),
      })
    } catch (e) { log(`注册 /state 失败：${errText(e)}`) }

    /* 配置：GET 只读，POST 保存并立刻生效 */
    try {
      register({
        path: '/api/dsh-macfan-control/config',
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          if (request.method === 'GET') return json({ ok: true, config: control.cfg })
          const body = await readBody(request)
          if (!body) return json({ ok: false, error: '请求体不是合法 JSON' }, 400)
          try {
            control.applyConfigObject(body, true)
            control.resetFailures()
            // pollSec 可能变了，重启定时器立刻生效
            control.stop()
            control.start()
            log(`配置已保存：enabled=${control.cfg.enabled} minRpm=${control.cfg.minRpm} 曲线 ${control.cfg.curve.length} 点`)
            return json({ ok: true, ...control.snapshot() })
          } catch (e) {
            return json({ ok: false, error: errText(e) }, 400)
          }
        },
      })
    } catch (e) { log(`注册 /config 失败：${errText(e)}`) }

    /* 开关 */
    try {
      register({
        path: '/api/dsh-macfan-control/enable',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const body = await readBody(request)
          if (body === null) return json({ ok: false, error: '请求体不是合法 JSON' }, 400)
          const enabled = !!body.enabled
          control.applyConfigObject({ ...control.cfg, enabled }, true)
          control.resetFailures()
          if (!enabled) await control.release(null)
          control.tick().catch(() => {})
          log(`风扇控制${enabled ? '启用' : '停用'}`)
          return json({ ok: true, ...control.snapshot() })
        },
      })
    } catch (e) { log(`注册 /enable 失败：${errText(e)}`) }

    /* 立即交还系统 */
    try {
      register({
        path: '/api/dsh-macfan-control/release',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async () => {
          const ok = await control.release(null)
          control.state.status = ok ? 'idle' : control.state.status
          control.state.lastWritten = null
          return json({ ok, ...control.snapshot() }, ok ? 200 : 500)
        },
      })
    } catch (e) { log(`注册 /release 失败：${errText(e)}`) }

    log('路由已注册到 /api/dsh-macfan-control')
  })
}

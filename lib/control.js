/**
 * dsh-macfan-control · 控制层
 *
 * 纯逻辑（曲线插值 / 夹紧 / 迟滞）与子进程调用分开，便于单测。
 * 温度阈值一律来自配置，代码里不出现任何具体温度数字。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/** 硬件物理范围（Mac16,10 单风扇），与配置无关 */
export const HW_MIN_RPM = 1000
export const HW_MAX_RPM = 4900

export const DEFAULT_CONFIG = {
  enabled: false,
  minRpm: 1000,
  pollSec: 3,
  hysteresisRpm: 80,
  curve: [
    { tempC: 40, rpm: 1000 },
    { tempC: 55, rpm: 1400 },
    { tempC: 70, rpm: 2200 },
    { tempC: 80, rpm: 3600 },
    { tempC: 90, rpm: 4900 },
  ],
}

/** 转速夹紧到硬件范围，超出直接夹不报错 */
export function clampRpm(rpm) {
  const n = Number(rpm)
  if (!Number.isFinite(n)) return HW_MIN_RPM
  return Math.min(HW_MAX_RPM, Math.max(HW_MIN_RPM, Math.round(n)))
}

/**
 * 曲线线性插值。
 * 低于最低点取最低点转速，高于最高点取最高点转速（不额外封顶，交给 clampRpm）。
 * 曲线点不足 2 个时用 minRpm 兜底。
 */
export function interpolateRpm(curve, tempC, minRpm = HW_MIN_RPM) {
  const pts = (Array.isArray(curve) ? curve : [])
    .filter((p) => p && Number.isFinite(Number(p.tempC)) && Number.isFinite(Number(p.rpm)))
    .map((p) => ({ tempC: Number(p.tempC), rpm: Number(p.rpm) }))
    .sort((a, b) => a.tempC - b.tempC)
  if (pts.length === 0) return clampRpm(minRpm)
  if (pts.length === 1) return clampRpm(Math.max(Number(minRpm) || 0, pts[0].rpm))
  const t = Number(tempC)
  if (!Number.isFinite(t)) return clampRpm(minRpm)
  let rpm
  if (t <= pts[0].tempC) rpm = pts[0].rpm
  else if (t >= pts[pts.length - 1].tempC) rpm = pts[pts.length - 1].rpm
  else {
    rpm = pts[pts.length - 1].rpm
    for (let i = 1; i < pts.length; i++) {
      if (t <= pts[i].tempC) {
        const a = pts[i - 1]
        const b = pts[i]
        const k = (t - a.tempC) / (b.tempC - a.tempC || 1)
        rpm = a.rpm + k * (b.rpm - a.rpm)
        break
      }
    }
  }
  return clampRpm(Math.max(Number(minRpm) || 0, rpm))
}

function run(bin, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    let done = false
    let child
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ code: -1, out: '', err: String(e?.message || e) })
      return
    }
    const timer = setTimeout(() => {
      if (!done) {
        done = true
        try { child.kill('SIGKILL') } catch {}
        resolve({ code: -2, out, err: err + ' timeout' })
      }
    }, timeoutMs)
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code: -1, out, err: String(e?.message || e) })
    })
    child.on('close', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code, out, err })
    })
  })
}

export class FanControl {
  /**
   * @param {object} opts
   * @param {string} opts.smcfanPath
   * @param {string} opts.configPath
   * @param {(m:string)=>void} [opts.log]
   */
  constructor({ smcfanPath, configPath, log }) {
    this.smcfan = smcfanPath
    this.configPath = configPath
    this.log = log || (() => {})
    this.cfg = { ...DEFAULT_CONFIG, curve: DEFAULT_CONFIG.curve.map((p) => ({ ...p })) }
    this.state = {
      enabled: false,
      tempC: null,
      fanRpm: null,
      mode: null,
      status: 'idle', // idle | ok | degraded
      degradedReason: null,
      targetRpm: null,
      lastWritten: null,
      lastSampleAt: null,
      lastError: null,
    }
    this.readFails = 0
    this.writeFails = 0
    this.busy = false
    this.timer = null
    this.touchTimer = null
  }

  loadConfig() {
    try {
      const raw = fs.readFileSync(this.configPath, 'utf8')
      const data = JSON.parse(raw)
      this.applyConfigObject(data, false)
      return true
    } catch {
      return false
    }
  }

  /** 校验并合并配置；write=false 只内存生效 */
  applyConfigObject(data, write = true) {
    const d = data && typeof data === 'object' ? data : {}
    const curve = Array.isArray(d.curve)
      ? d.curve
          .map((p) => ({ tempC: Number(p?.tempC), rpm: Number(p?.rpm) }))
          .filter((p) => Number.isFinite(p.tempC) && Number.isFinite(p.rpm))
          .sort((a, b) => a.tempC - b.tempC)
      : this.cfg.curve
    if (curve.length < 2) throw new Error('曲线至少要 2 个点')
    const cfg = {
      enabled: d.enabled === undefined ? this.cfg.enabled : !!d.enabled,
      minRpm: clampRpm(d.minRpm === undefined ? this.cfg.minRpm : d.minRpm),
      pollSec: Math.min(60, Math.max(1, Number(d.pollSec) || this.cfg.pollSec || 3)),
      hysteresisRpm: Math.min(500, Math.max(0, Number(d.hysteresisRpm ?? this.cfg.hysteresisRpm))),
      curve,
    }
    this.cfg = cfg
    this.state.enabled = cfg.enabled
    if (write) this.writeConfig()
    return cfg
  }

  writeConfig() {
    const dir = path.dirname(this.configPath)
    fs.mkdirSync(dir, { recursive: true })
    const tmp = `${this.configPath}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(this.cfg, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, this.configPath)
  }

  async readInfo() {
    const r = await run(this.smcfan, ['info'], 4000)
    if (r.code !== 0) {
      this.state.lastError = `smcfan info 退出码 ${r.code} ${r.err.trim()}`.trim()
      return null
    }
    const line = r.out.trim().split('\n').pop() || ''
    try {
      const j = JSON.parse(line)
      return j
    } catch {
      this.state.lastError = 'smcfan info 输出不是 JSON'
      return null
    }
  }

  async release(reason) {
    const r = await run(this.smcfan, ['auto'], 5000)
    if (r.code !== 0) {
      this.state.lastError = `smcfan auto 失败 退出码 ${r.code} ${r.err.trim()}`.trim()
      return false
    }
    this.state.lastWritten = null
    // 交还后立刻刷新读数，别让前端拿着交还前的 mode 显示
    const info = await this.readInfo()
    if (info) {
      if (typeof info.tempC === 'number') this.state.tempC = info.tempC
      if (typeof info.fanRpm === 'number') this.state.fanRpm = info.fanRpm
      if (typeof info.mode === 'number') this.state.mode = info.mode
      this.state.lastSampleAt = Date.now()
    }
    if (reason) {
      this.state.degradedReason = reason
    } else if (!this.cfg.enabled) {
      this.state.status = 'idle'
      this.state.degradedReason = null
      this.state.targetRpm = null
    }
    return true
  }

  degrade(reason) {
    this.state.status = 'degraded'
    this.state.degradedReason = reason
    this.log(`降级：${reason}，交还系统`)
    this.release(reason).catch(() => {})
  }

  /** 清掉故障计数并允许重新接管（保存配置 / 手动重启时调用） */
  resetFailures() {
    this.readFails = 0
    this.writeFails = 0
    if (this.state.status === 'degraded') {
      this.state.status = this.cfg.enabled ? 'ok' : 'idle'
      this.state.degradedReason = null
    }
  }

  async tick() {
    if (this.busy) return
    this.busy = true
    try {
      const info = await this.readInfo()
      if (!info) {
        this.readFails++
        if (this.readFails >= 3 && this.cfg.enabled && this.state.status !== 'degraded') {
          this.degrade(`连续 ${this.readFails} 次读温度失败`)
        }
        return
      }
      this.readFails = 0
      this.state.tempC = typeof info.tempC === 'number' ? info.tempC : null
      this.state.fanRpm = typeof info.fanRpm === 'number' ? info.fanRpm : null
      this.state.mode = typeof info.mode === 'number' ? info.mode : null
      this.state.lastSampleAt = Date.now()

      if (!this.cfg.enabled) {
        // 关闭状态下若发现还停在手动模式，交还系统
        if (this.state.mode === 1) await this.release(null)
        this.state.status = 'idle'
        this.state.degradedReason = null
        this.state.targetRpm = null
        this.state.lastWritten = null
        return
      }

      if (this.state.status === 'degraded') return

      if (this.state.tempC === null) return
      const target = interpolateRpm(this.cfg.curve, this.state.tempC, this.cfg.minRpm)
      this.state.targetRpm = target

      const hyst = Number(this.cfg.hysteresisRpm) || 0
      const last = this.state.lastWritten
      if (last !== null && this.state.mode === 1 && Math.abs(target - last) < hyst) return

      const r = await run(this.smcfan, ['set', String(target)], 6000)
      if (r.code !== 0) {
        this.writeFails++
        this.state.lastError = `smcfan set 退出码 ${r.code} ${r.err.trim()}`.trim()
        if (this.writeFails >= 3) this.degrade(`连续 ${this.writeFails} 次写 SMC 失败`)
        return
      }
      this.writeFails = 0
      this.state.lastWritten = target
      this.state.status = 'ok'
      this.state.degradedReason = null
      this.state.lastError = null
    } finally {
      this.busy = false
    }
  }

  start() {
    if (this.timer) return
    const period = Math.max(1, Number(this.cfg.pollSec) || 3) * 1000
    this.timer = setInterval(() => { this.tick().catch(() => {}) }, period)
    if (this.timer.unref) this.timer.unref()
    this.tick().catch(() => {})
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** 供前端展示的快照 */
  snapshot() {
    return {
      ...this.state,
      config: this.cfg,
      hwMinRpm: HW_MIN_RPM,
      hwMaxRpm: HW_MAX_RPM,
    }
  }
}

/**
 * dsh-macfan-control — client 半部分（浏览器）
 *
 * 在 dsh 设置页注册一个 `settings.section` 分区：「Mac 风扇控制」。
 * 内容：实时温度/转速/模式 + 启用开关 + 曲线编辑器 + 最低转速 + 保存/交还。
 *
 * ⚠️ 注册方式照 dsh-credentials-admin：设置分区不占侧栏、不占 `main`。
 * 设置页容器比主视图窄，布局一律 flex-wrap / auto-fit 网格，禁止固定宽高与自身滚动容器。
 * ⚠️ 配色全部走 `var(--dsw-alias-*)`，跟随 dsh 主题；不硬编码颜色。
 */
window.__ModuleLoader__.load({
  id: 'dsh-macfan-control',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const SECTION_ID = 'fan'
    const API = '/api/dsh-macfan-control'

    const C = {
      bg: 'var(--dsw-alias-bg-base)',
      hover: 'var(--dsw-alias-interactive-bg-hover)',
      border: 'var(--dsw-alias-border-l2)',
      borderStrong: 'var(--dsw-alias-border-l3)',
      text: 'var(--dsw-alias-label-primary)',
      secondary: 'var(--dsw-alias-label-secondary)',
      tertiary: 'var(--dsw-alias-label-tertiary)',
      caption: 'var(--dsw-alias-label-caption)',
      success: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      danger: 'var(--dsw-alias-label-error)',
      business: 'var(--dsw-alias-state-business-primary)',
    }

    // 设置页内容列：不自带高度和滚动，交给设置外壳；间距靠 gap。
    const pageRoot = {
      display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0, width: '100%',
      boxSizing: 'border-box', color: C.text, fontSize: 13, lineHeight: 1.6,
    }
    const card = {
      border: `1px solid ${C.border}`, borderRadius: 10, padding: '10px 12px',
      background: 'transparent', minWidth: 0, boxSizing: 'border-box',
    }
    const inputStyle = {
      width: 76, minWidth: 0, maxWidth: '100%', padding: '4px 7px', borderRadius: 7,
      border: `1px solid ${C.border}`, background: 'transparent', color: C.text,
      fontSize: 13, boxSizing: 'border-box', fontFamily: 'inherit',
    }
    const btn = (primary) => ({
      padding: '5px 12px', borderRadius: 7, cursor: 'pointer', fontSize: 13,
      border: `1px solid ${primary ? 'transparent' : C.border}`,
      background: primary ? C.business : 'transparent',
      color: primary ? '#fff' : C.text, fontFamily: 'inherit', whiteSpace: 'nowrap',
      flex: 'none',
    })

    async function getJson(p, base = API) {
      const res = await fetch(base + p, { credentials: 'same-origin' })
      const data = await res.json().catch(() => null)
      if (!data || data.ok !== true) throw new Error(data?.error || `请求失败（${res.status}）`)
      return data
    }
    async function postJson(p, body, base = API) {
      const res = await fetch(base + p, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      })
      const data = await res.json().catch(() => null)
      if (!data || data.ok !== true) throw new Error(data?.error || `请求失败（${res.status}）`)
      return data
    }

    const fmtTemp = (v) => (typeof v === 'number' ? `${v.toFixed(1)}°C` : '—')
    const fmtRpm = (v) => (typeof v === 'number' ? `${Math.round(v)} RPM` : '—')
    const modeText = (m) => (m === 1 ? '手动' : m === 0 ? '系统' : '—')
    const statusText = (s) => (s === 'degraded' ? '降级' : s === 'ok' ? '正常' : s === 'idle' ? '未启用' : '—')

    const cloneCurve = (c) => (Array.isArray(c) ? c.map((p) => ({ tempC: p.tempC, rpm: p.rpm })) : [])

    /** 设置页分区组件：props 来自注册时的 inject()，含 api 前缀与外壳的 close。 */
    function FanSection(props) {
      const api = props?.api || API
      const [live, setLive] = useState(null)
      const [draft, setDraft] = useState(null)
      const [dirty, setDirty] = useState(false)
      const [err, setErr] = useState(null)
      const [msg, setMsg] = useState(null)
      const dirtyRef = useRef(false)
      dirtyRef.current = dirty

      const load = useCallback(async () => {
        try {
          const d = await getJson('/state', api)
          setLive(d)
          if (!dirtyRef.current) {
            setDraft({
              enabled: !!d.config?.enabled,
              minRpm: d.config?.minRpm ?? 1000,
              curve: cloneCurve(d.config?.curve),
            })
          }
          setErr(null)
        } catch (e) {
          setErr(e.message)
        }
      }, [api])

      useEffect(() => {
        load()
        const t = setInterval(load, 2500)
        return () => clearInterval(t)
      }, [load])

      const save = async () => {
        if (!draft) return
        setMsg(null)
        setErr(null)
        try {
          await postJson('/config', {
            enabled: draft.enabled,
            minRpm: Number(draft.minRpm),
            curve: draft.curve.map((p) => ({ tempC: Number(p.tempC), rpm: Number(p.rpm) })),
          }, api)
          setDirty(false)
          setMsg('已保存，立刻生效')
          await load()
        } catch (e) {
          setErr(e.message)
        }
      }

      const setEnabled = async (on) => {
        setDraft((d) => (d ? { ...d, enabled: on } : d))
        setDirty(true)
        try {
          const r = await postJson('/enable', { enabled: on }, api)
          setLive(r)
          setMsg(on ? '已启用，正在接管风扇' : '已停用，交还系统')
          setDirty(false)
          await load()
        } catch (e) {
          setErr(e.message)
        }
      }

      const release = async () => {
        try {
          const r = await postJson('/release', {}, api)
          setLive(r)
          setMsg('已交还系统')
          await load()
        } catch (e) {
          setErr(e.message)
        }
      }

      const updatePoint = (i, key, val) => {
        setDraft((d) => {
          if (!d) return d
          const curve = cloneCurve(d.curve)
          curve[i] = { ...curve[i], [key]: val === '' ? '' : Number(val) }
          return { ...d, curve }
        })
        setDirty(true)
      }
      const addPoint = () => {
        setDraft((d) => {
          if (!d) return d
          const curve = cloneCurve(d.curve)
          const last = curve[curve.length - 1] || { tempC: 40, rpm: 1000 }
          curve.push({ tempC: Number(last.tempC) + 5, rpm: Number(last.rpm) })
          curve.sort((a, b) => Number(a.tempC) - Number(b.tempC))
          return { ...d, curve }
        })
        setDirty(true)
      }
      const removePoint = (i) => {
        setDraft((d) => {
          if (!d || d.curve.length <= 2) return d
          const curve = cloneCurve(d.curve)
          curve.splice(i, 1)
          return { ...d, curve }
        })
        setDirty(true)
      }

      const degraded = live?.status === 'degraded'
      const badgeColor = degraded ? C.danger : live?.config?.enabled ? C.success : C.secondary

      const badge = {
        fontSize: 12, padding: '2px 8px', borderRadius: 999,
        border: `1px solid ${badgeColor}`, color: badgeColor, flex: 'none',
      }
      const topBar = h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
        h('div', { style: { fontWeight: 500 } }, '运行状态'),
        h('div', { style: badge }, statusText(live?.status)),
        h(
          'div',
          { style: { marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' } },
          h('button', { style: btn(false), onClick: release, title: '写 F0Md=0 交还系统' }, '交还系统'),
          h('button', { style: btn(true), onClick: save }, '保存'),
        ),
      )

      const metrics = h(
        'div',
        { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(108px, 1fr))', gap: 8 } },
        ...[
          ['当前温度', fmtTemp(live?.tempC)],
          ['当前转速', fmtRpm(live?.fanRpm)],
          ['模式', modeText(live?.mode)],
          ['目标转速', fmtRpm(live?.targetRpm)],
        ].map(([k, v]) =>
          h(
            'div',
            { key: k, style: { ...card, padding: '8px 10px' } },
            h('div', { style: { fontSize: 11, color: C.caption, whiteSpace: 'nowrap' } }, k),
            h('div', { style: { fontSize: 17, fontWeight: 600, fontVariantNumeric: 'tabular-nums', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, v),
          ),
        ),
      )

      const degradedBox = degraded
        ? h(
            'div',
            { style: { ...card, borderColor: C.danger, color: C.danger } },
            `已降级交还系统：${live?.degradedReason || '未知原因'}`,
          )
        : null

      const switchRow = h(
        'div',
        { style: { ...card, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
        h('div', { style: { flex: '1 1 160px', minWidth: 0 } },
          h('div', { style: { fontWeight: 500 } }, '启用风扇控制'),
          h('div', { style: { fontSize: 12, color: C.caption } },
            live?.config?.enabled ? '按曲线接管转速' : '交还系统，由固件决定'),
        ),
        h('button', {
          style: { ...btn(!draft?.enabled), minWidth: 64 },
          onClick: () => setEnabled(!draft?.enabled),
        }, draft?.enabled ? '停用' : '启用'),
      )

      const curveRows = (draft?.curve || []).map((p, i) =>
        h(
          'div',
          { key: i, style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6, flexWrap: 'wrap' } },
          h('span', { style: { fontSize: 11, color: C.caption, flex: 'none' } }, `第 ${i + 1} 点`),
          h('input', {
            style: inputStyle, type: 'number', value: p.tempC,
            onChange: (e) => updatePoint(i, 'tempC', e.target.value),
          }),
          h('span', { style: { fontSize: 11, color: C.secondary } }, '℃'),
          h('input', {
            style: inputStyle, type: 'number', value: p.rpm,
            onChange: (e) => updatePoint(i, 'rpm', e.target.value),
          }),
          h('span', { style: { fontSize: 11, color: C.secondary } }, 'RPM'),
          h('button', {
            style: { ...btn(false), padding: '3px 8px', fontSize: 12, marginLeft: 'auto' },
            disabled: (draft?.curve || []).length <= 2,
            onClick: () => removePoint(i),
            title: '至少保留 2 个点',
          }, '删除'),
        ),
      )

      const curveBox = h(
        'div',
        { style: card },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' } },
          h('div', { style: { fontWeight: 500 } }, '温度曲线'),
          h('button', { style: { ...btn(false), marginLeft: 'auto', padding: '3px 8px', fontSize: 12 }, onClick: addPoint }, '添加点'),
        ),
        curveRows,
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 10, flexWrap: 'wrap' } },
          h('span', { style: { fontSize: 12 } }, '最低转速'),
          h('input', {
            style: inputStyle, type: 'number', value: draft?.minRpm ?? 1000,
            onChange: (e) => {
              setDraft((d) => (d ? { ...d, minRpm: e.target.value === '' ? '' : Number(e.target.value) } : d))
              setDirty(true)
            },
          }),
          h('span', { style: { fontSize: 11, color: C.caption } },
            `硬件范围 ${live?.hwMinRpm ?? 1000}–${live?.hwMaxRpm ?? 4900} RPM`),
        ),
      )

      const noteBox = h(
        'div',
        { style: { fontSize: 11, lineHeight: 1.7, color: C.caption } },
        '低于最低温度点取最低点转速，高于最高点取最高点转速（不会交还系统）；目标与当前相差不足 80 RPM 不写入。',
      )

      return h(
        'div',
        { style: pageRoot },
        topBar,
        metrics,
        degradedBox,
        switchRow,
        curveBox,
        noteBox,
        err ? h('div', { style: { ...card, borderColor: C.danger, color: C.danger } }, err) : null,
        msg ? h('div', { style: { fontSize: 12, color: C.success } }, msg) : null,
      )
    }

    // ── 侧边栏图标：线条风扇 ───────────────────────────────────────────
    const inject = ['slots']

    function apply(ctx) {
      // 设置页分区：不占侧栏、不占 main。order 28 = 记账(27) 之后、凭据管理(60) 之前的空档。
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: SECTION_ID,
            order: 28,
            label: () => 'Mac 风扇控制',
            inject: () => ({ api: API }),
          },
          FanSection,
        ),
      )
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})

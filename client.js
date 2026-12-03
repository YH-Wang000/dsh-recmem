/**
 * 插件 Client 半：会话标题旁的「记忆」配置面板。
 *
 * 与 Host 的通信方式（实测确认，非猜测）：
 * - 静态 bundle 的 client 半拿不到动态包的 `host.call`；
 * - 正确的通道是 `ctx.remote.<namespace>`，它受 Cordis 的注入守卫保护：
 *     inject: ['remote']             → 能读 ctx.remote，但读 ctx.remote.commands 会抛
 *     inject: ['remote.commands']    → 能读 sub-namespace，但读 ctx.remote 会抛
 *   所以两个都要声明。
 * - 返回被包一层 RemoteResult 信封：{ ok, value: { commandId, result } }，
 *   业务文本在 value.result.text 里（/memory config 返回 JSON 字符串）。
 *
 * UI 细节：
 * - 挂载点 conversation.session.header.actions（官方描述："Title-adjacent Session
 *   actions"），即标题右侧；
 * - 该区域会裁剪 overflow，所以面板必须 portal 到 document.body；
 * - 点面板外或 Esc 关闭；切换即时生效（Host 写 storage，下次读取立刻反映）。
 *
 * 代价：每次读写都会通过 commands.execute 走一次命令，因而在对话里留下一条
 * 命令记录。这是 DSH 的审计机制，属于预期行为。
 */
window.__ModuleLoader__.load({
  id: 'dsh-recmem',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    let createPortal = null
    try {
      const dom = require('react-dom')
      createPortal = dom && dom.createPortal ? dom.createPortal : null
    } catch {
      createPortal = null
    }

    const S = {
      button: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        height: '24px',
        padding: '0 8px',
        border: '1px solid var(--dsw-alias-border-default, rgba(127,127,127,0.35))',
        borderRadius: '6px',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        fontSize: '12px',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      dot: { width: '6px', height: '6px', borderRadius: '50%', display: 'inline-block' },
      panel: {
        position: 'fixed',
        zIndex: 1000,
        width: '288px',
        padding: '12px',
        border: '1px solid var(--dsw-alias-border-default, rgba(127,127,127,0.35))',
        borderRadius: '10px',
        background: 'var(--dsw-alias-bg-elevated, #ffffff)',
        color: 'inherit',
        boxShadow: '0 8px 28px rgba(0,0,0,0.18)',
        fontSize: '12px',
      },
      title: { fontWeight: 600, marginBottom: '8px' },
      row: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '10px',
        padding: '6px 0',
      },
      rowLabel: { lineHeight: 1.3 },
      hint: { opacity: 0.6, fontSize: '11px', marginTop: '2px' },
      switch: {
        position: 'relative',
        flex: '0 0 auto',
        width: '30px',
        height: '16px',
        borderRadius: '8px',
        border: 'none',
        cursor: 'pointer',
        padding: 0,
      },
      knob: {
        position: 'absolute',
        top: '3px',
        left: '3px',
        width: '10px',
        height: '10px',
        borderRadius: '50%',
        background: '#fff',
        transition: 'transform 120ms ease',
        display: 'block',
      },
      meta: { opacity: 0.6, fontSize: '11px', marginTop: '8px', lineHeight: 1.5 },
      error: {
        marginTop: '8px',
        padding: '6px 8px',
        borderRadius: '6px',
        background: 'rgba(239,68,68,0.12)',
        color: '#ef4444',
        fontSize: '11px',
        wordBreak: 'break-word',
      },
      warn: {
        margin: '8px 0',
        padding: '8px 10px',
        borderRadius: '6px',
        background: 'rgba(245,158,11,0.12)',
        color: 'inherit',
        fontSize: '11px',
        lineHeight: 1.55,
        whiteSpace: 'pre-wrap',
      },
      warnTitle: { fontWeight: 600, marginBottom: '4px' },
      page: { maxWidth: '560px', padding: '8px 4px', fontSize: '13px', lineHeight: 1.6 },
      pageTitle: { fontSize: '16px', fontWeight: 600, margin: '0 0 8px' },
      pageText: { opacity: 0.75, margin: '0 0 16px' },
      pageHint: { opacity: 0.55, fontSize: '11px', marginTop: '10px', wordBreak: 'break-all' },
      card: {
        border: '1px solid var(--dsw-alias-border-default, rgba(127,127,127,0.35))',
        borderRadius: '10px',
        padding: '14px',
      },
      statusLine: { display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 500 },
      progressWrap: {
        position: 'relative',
        height: '22px',
        marginTop: '12px',
        borderRadius: '6px',
        background: 'rgba(127,127,127,0.15)',
        overflow: 'hidden',
      },
      progressBar: { height: '100%', background: 'rgba(79,124,255,0.35)', transition: 'width 200ms ease' },
      progressText: {
        position: 'absolute',
        inset: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: '11px',
      },
      actions: { display: 'flex', alignItems: 'center', gap: '10px', marginTop: '14px', flexWrap: 'wrap' },
      primary: {
        height: '28px',
        padding: '0 12px',
        borderRadius: '6px',
        border: 'none',
        background: '#4f7cff',
        color: '#fff',
        fontSize: '12px',
        cursor: 'pointer',
      },
    }

    function commandsOf(ctx) {
      const problems = []
      try {
        const direct = ctx.remote
        if (direct && direct.commands) return direct.commands
      } catch (error) {
        problems.push('ctx.remote: ' + ((error && error.message) || error))
      }
      try {
        const viaGet = ctx.get('remote')
        if (viaGet && viaGet.commands) return viaGet.commands
      } catch (error) {
        problems.push('ctx.get(remote): ' + ((error && error.message) || error))
      }
      throw new Error('拿不到 commands 命名空间 → ' + (problems.join(' | ') || 'unknown'))
    }

    function execute(ctx, line, sessionId) {
      const commands = commandsOf(ctx)
      return commands.execute(sessionId, line, [], new AbortController().signal)
    }

    /** Remote 调用可能带 { ok, value } 信封，统一剥一层。 */
    function unwrap(execution) {
      if (execution && typeof execution === 'object' && 'value' in execution && 'ok' in execution) {
        return execution.value
      }
      return execution
    }

    function configFrom(execution) {
      const body = unwrap(execution)
      const result = body && body.result
      if (!result) return null
      if (result.kind === 'error') throw new Error(result.text || '命令执行失败')
      const text = result.text
      if (!text) return null
      try {
        const parsed = JSON.parse(text)
        return parsed && typeof parsed === 'object' ? parsed : null
      } catch {
        return null
      }
    }

    function ToggleRow(label, hint, checked, onChange, disabled) {
      return h(
        'div',
        { style: S.row, key: label },
        h('div', null, h('div', { style: S.rowLabel }, label), hint ? h('div', { style: S.hint }, hint) : null),
        h(
          'button',
          {
            type: 'button',
            role: 'switch',
            'aria-checked': !!checked,
            'aria-label': label,
            disabled: !!disabled,
            onClick: () => onChange(!checked),
            style: { ...S.switch, background: checked ? '#4f7cff' : 'rgba(127,127,127,0.35)' },
          },
          h('span', { style: { ...S.knob, transform: checked ? 'translateX(14px)' : 'translateX(0)' } }),
        ),
      )
    }

    /** 把降级原因翻译成用户能看懂的话。 */
    function degradedText(config) {
      const reason = String(config.degradedReason || '')
      const lines = []
      if (reason === 'model-not-downloaded') lines.push('本地 embedding 模型还没下载。')
      else if (reason === 'configured') lines.push('配置里指定了字面匹配（lexical），未使用语义模型。')
      else if (reason) lines.push('模型加载失败：' + reason)
      else return ''

      lines.push('影响：记忆仍会写入，但"两句话像不像"只能按字面判断，同义改写会漏判。')
      if (config.modelError) lines.push('上次下载失败：' + config.modelError)
      lines.push('修复：设置 → 记忆 → 下载模型（约 24 MB，支持重试）。')
      return lines.join('\n')
    }

    function MemoryConfig(props, ctx) {
      const sessionId = props && props.sessionId ? String(props.sessionId) : undefined
      const [open, setOpen] = React.useState(false)
      const [config, setConfig] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [pos, setPos] = React.useState({ top: 0, right: 8 })
      const buttonRef = React.useRef(null)
      const panelRef = React.useRef(null)

      const load = React.useCallback(async () => {
        if (!sessionId) {
          setError('没有会话上下文')
          return
        }
        setBusy(true)
        setError('')
        try {
          const execution = await execute(ctx, '/memory config', sessionId)
          const parsed = configFrom(execution)
          if (!parsed) throw new Error('命令返回无法解析：' + JSON.stringify(execution))
          setConfig(parsed)
        } catch (caught) {
          setError(String((caught && caught.message) || caught))
        }
        setBusy(false)
      }, [sessionId])

      React.useEffect(() => {
        if (!open) return
        const el = buttonRef.current
        if (el) {
          const rect = el.getBoundingClientRect()
          setPos({ top: Math.round(rect.bottom + 6), right: Math.max(8, Math.round(window.innerWidth - rect.right)) })
        }
        load()
      }, [open, load])

      React.useEffect(() => {
        if (!open) return
        const onPointerDown = event => {
          if (panelRef.current && panelRef.current.contains(event.target)) return
          if (buttonRef.current && buttonRef.current.contains(event.target)) return
          setOpen(false)
        }
        const onKeyDown = event => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('mousedown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      async function toggle(key, nextValue) {
        const line = key === 'rawRecall' ? `/memory raw ${nextValue ? 'on' : 'off'}` : `/memory project ${nextValue ? 'on' : 'off'}`
        setBusy(true)
        setError('')
        try {
          const execution = await execute(ctx, line, sessionId)
          const body = unwrap(execution)
          const result = body && body.result
          if (result && result.kind === 'error') throw new Error(result.text || '命令执行失败')
          setConfig(current => (current ? { ...current, [key]: nextValue } : current))
        } catch (caught) {
          setError(String((caught && caught.message) || caught))
        }
        setBusy(false)
      }

      const enabled = config ? config.enabled !== false : true
      const rawRecall = !!(config && config.rawRecall)
      const active = enabled && (config ? config.effective === 'on' : true)
      const degraded = Boolean(config && config.degraded)
      const warning = config ? degradedText(config) : ''

      const button = h(
        'button',
        {
          ref: buttonRef,
          type: 'button',
          onClick: () => setOpen(value => !value),
          title: degraded ? '记忆：语义模型未就绪，点开查看原因' : '本项目的记忆设置',
          style: { ...S.button, opacity: degraded ? 0.55 : 1 },
        },
        h('span', {
          style: { ...S.dot, background: degraded ? '#9ca3af' : active ? '#34d399' : 'rgba(127,127,127,0.45)' },
        }),
        degraded ? '记忆（字面）' : '记忆',
      )

      const panel = open
        ? h(
            'div',
            { ref: panelRef, style: { ...S.panel, top: pos.top, right: pos.right }, role: 'dialog', 'aria-label': '记忆设置' },
            h('div', { style: S.title }, '本项目记忆'),
            warning ? h('div', { style: S.warn }, h('div', { style: S.warnTitle }, '语义记忆未启用'), warning) : null,
            config
              ? h(
                  'div',
                  null,
                  ToggleRow('启用记忆', '停用后不写入、不读取', enabled, value => toggle('enabled', value), busy),
                  ToggleRow('原始回合召回', '更全，但更慢、更吵', rawRecall, value => toggle('rawRecall', value), busy),
                  h(
                    'div',
                    { style: S.meta },
                    `会话开关：${config.mode} → ${config.effective === 'on' ? '开' : '关'}　回合 ${config.turns}　条目 ${config.nodes}`,
                  ),
                )
              : h('div', { style: S.meta }, busy ? '读取中…' : '无数据'),
            error ? h('div', { style: S.error }, error) : null,
            h('div', { style: S.meta }, '也可用命令：/memory raw on|off、/memory project on|off'),
          )
        : null

      const overlay = panel && createPortal ? createPortal(panel, document.body) : panel
      return h(React.Fragment, null, button, overlay)
    }

    /** 设置页：模型按需下载（不再随包分发）。 */
    function MemoryModelPage() {
      const [status, setStatus] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)

      const load = React.useCallback(async () => {
        try {
          const response = await fetch('/api/memory-recmem/status', { cache: 'no-store' })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          setStatus(await response.json())
        } catch (caught) {
          setError(String((caught && caught.message) || caught))
        }
      }, [])

      React.useEffect(() => {
        load()
      }, [load])

      React.useEffect(() => {
        if (!status || !status.downloading) return
        const timer = setTimeout(load, 800)
        return () => clearTimeout(timer)
      }, [status, load])

      async function start() {
        setBusy(true)
        setError('')
        try {
          const response = await fetch('/api/memory-recmem/download', { method: 'POST' })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          await load()
        } catch (caught) {
          setError(String((caught && caught.message) || caught))
        }
        setBusy(false)
      }

      const mb = value => `${((Number(value) || 0) / 1048576).toFixed(1)} MB`
      const progress = status && status.progress ? status.progress : { downloaded: 0, total: 0 }
      const percent = progress.total > 0 ? Math.min(100, Math.round((progress.downloaded / progress.total) * 100)) : 0
      const degraded = status
        ? degradedText({ degradedReason: status.degradedReason, modelError: status.error })
        : ''

      return h(
        'div',
        { style: S.page },
        h('h2', { style: S.pageTitle }, '记忆模型'),
        h(
          'p',
          { style: S.pageText },
          '语义记忆需要一个本地 embedding 模型（bge-small-zh-v1.5，约 24 MB）。模型不随插件分发，首次使用请在此下载；未下载时插件会退化为字面匹配。',
        ),
        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: S.statusLine },
            h('span', { style: { ...S.dot, background: status && status.installed ? '#34d399' : 'rgba(127,127,127,0.45)' } }),
            status
              ? status.installed
                ? `已安装 · ${mb(status.bytes)}`
                : `未安装 · 需要约 ${mb(status.totalBytes)}`
              : '读取中…',
          ),
          status && status.downloading
            ? h(
                'div',
                { style: S.progressWrap },
                h('div', { style: { ...S.progressBar, width: percent + '%' } }),
                h('span', { style: S.progressText }, `${percent}%　${mb(progress.downloaded)} / ${mb(progress.total)}　${progress.current || ''}`),
              )
            : null,
          h(
            'div',
            { style: S.actions },
            h(
              'button',
              { type: 'button', onClick: start, disabled: busy || (status && status.downloading), style: S.primary },
              status && status.installed ? '重新下载' : '下载模型',
            ),
            h('span', { style: S.hint }, status ? status.dir : ''),
          ),
          status && status.error ? h('div', { style: S.error }, status.error) : null,
          degraded ? h('div', { style: S.warn }, h('div', { style: S.warnTitle }, '语义记忆未启用'), degraded) : null,
          error ? h('div', { style: S.error }, error) : null,
          h('div', { style: S.pageHint }, `下载源：${status ? status.baseUrl : '…'}　可在 cordis.patch.yml 的 model.baseUrl 修改`),
        ),
      )
    }

    return {
      // ctx.remote 与 ctx.remote.commands 是两个独立的守卫：
      // 只声明 'remote' 时 sub-namespace 不可读；只声明 'remote.commands' 时 ctx.remote 不可读。
      inject: ['slots', 'remote', 'remote.commands'],
      apply(ctx) {
        // 组件需要在 apply 的闭包里拿到注入后的 ctx，所以用箭头包一层
        const Component = props => MemoryConfig(props, ctx)
        ctx.slots.inject('conversation.session.header.actions', () =>
          ctx.slots.register(
            {
              name: 'conversation.session.header.actions',
              id: 'memory-recmem-config',
              order: 50,
              label: '记忆设置',
            },
            Component,
          ),
        )
        // 设置页：模型下载
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'memory-recmem',
              order: 60,
              label: '记忆',
            },
            () => h(MemoryModelPage),
          ),
        )
      },
    }
  },
})

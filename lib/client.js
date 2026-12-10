window.__ModuleLoader__.load({
  id: '@local/dsh-chat-inspector',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'chat-inspector'
    const BASE = '/dsh-chat-inspector/'

    // A small chat-bubble glyph for the sidebar launcher. The sidebar owns the
    // row and its accessible label; we only supply the icon at the requested size.
    function PanelIcon({ size }) {
      const edge = typeof size === 'number' ? size : 18
      return h('svg', {
        width: edge, height: edge, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round',
        strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
        h('path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }),
        h('path', { d: 'M8 10h8M8 14h5' })
      )
    }

    // The full-page dashboard. Same-origin iframe so its fetch() calls to
    // /dsh-chat-inspector/records reach the Host half and use the local file.
    function DashboardPage() {
      return h('div', {
        style: { width: '100%', height: '100%', minHeight: 0, overflow: 'hidden', background: '#f4f6fb' },
      },
        h('iframe', {
          src: BASE,
          title: '聊天记录检查仪表盘',
          style: { width: '100%', height: '100%', border: 0, display: 'block' },
        })
      )
    }

    function apply(ctx) {
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
      }, DashboardPage))

      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 40,
        label: '聊天记录检查仪表盘',
      }, PanelIcon))
    }

    return { name: 'dsh-chat-inspector', inject: ['slots'], apply }
  },
})

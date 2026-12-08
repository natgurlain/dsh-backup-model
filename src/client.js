/**
 * Browser half of `@natgurlain/dsh-backup-model`: the line in the chat that
 * says the backup model is answering and why, and the one that says the main
 * model is back. Both are drawn from the plugin's records in the chat's log
 * (notices.ts), so they are still there when the chat is opened again.
 *
 * Hand-written for dsh's module loader (no build step): `pnpm run build`
 * copies it to lib/client.js.
 */
window.__ModuleLoader__.load({
  id: '@natgurlain/dsh-backup-model',
  factory: (require) => {
    const module = { exports: {} }
    const React = require('react')
    const h = React.createElement

    const NS = 'backup-model'
    const KIND = 'backup-model-switch'
    const RECORD = 'plugin:dsh-backup-model/switch'
    const STYLE_ID = '@natgurlain/dsh-backup-model/notice'

    const dictionaries = {
      en: {
        'backup.title': 'Backup model answering',
        'backup.titleSubagent': 'Backup model answering for a subagent',
        'backup.unreachable': '{0} can\'t be reached, so {1} answers and receives this conversation.',
        'backup.unavailable': '{0} is not available right now, so {1} answers and receives this conversation.',
        'backup.images': 'It can\'t see the images in this chat.',
        'main.title': 'Main model is back',
        'main.titleSubagent': 'Main model is back for a subagent',
        'main.text': '{0} answers again instead of {1}.',
      },
      zh: {
        'backup.title': '备用模型正在回答',
        'backup.titleSubagent': '备用模型正在为子代理回答',
        'backup.unreachable': '无法连接 {0}，改由 {1} 回答，并会收到此对话的内容。',
        'backup.unavailable': '{0} 暂时不可用，改由 {1} 回答，并会收到此对话的内容。',
        'backup.images': '它看不到此对话中的图片。',
        'main.title': '主模型已恢复',
        'main.titleSubagent': '子代理的主模型已恢复',
        'main.text': '{0} 已恢复回答，不再使用 {1}。',
      },
    }

    const fill = (template, ...values) => values.reduce((text, value, i) => text.replace(`{${i}}`, () => value), template)
    const label = (route) => `${route.provider}/${route.model}`
    const isRoute = (value) => typeof value?.provider === 'string' && typeof value.model === 'string'

    /** One row per record, kept out of the folded "steps" of a finished turn. */
    const definition = {
      kind: KIND,
      target: 'chat',
      match: {
        [RECORD]: (event) => isRoute(event.data?.main) && isRoute(event.data.backup) ? { id: String(event.seq), role: 'start' } : null,
      },
      start: (_context, match) => ({ seq: match.event.seq, record: match.event.data }),
      update: (context) => context.state,
      buildViewNode: (context) => context.state === undefined ? null : {
        key: context.key,
        kind: KIND,
        id: context.id,
        target: 'chat',
        anchorSeq: context.state.seq,
        location: context.start?.location ?? context.matches[0]?.location ?? { kind: 'unresolved' },
        visibility: 'visible',
        groupTree: 'turn',
        data: context.state.record,
      },
    }

    function Notice({ node, t }) {
      const say = typeof t === 'function' ? t : (key) => dictionaries.en[key]
      const record = node.data
      const onBackup = record.to === 'backup'
      const title = say(`${onBackup ? 'backup' : 'main'}.title${record.subagent === true ? 'Subagent' : ''}`)
      const text = onBackup
        ? fill(say(record.why === 'unavailable' ? 'backup.unavailable' : 'backup.unreachable'), label(record.main), label(record.backup))
        : fill(say('main.text'), label(record.main), label(record.backup))
      return h('div', { className: 'dshBackupModel', role: 'note', 'data-to': onBackup ? 'backup' : 'main' },
        h('span', { className: 'dshBackupModelDot', 'aria-hidden': true }),
        h('div', null,
          h('strong', null, title), ' ', text,
          record.imagesHidden === true ? ` ${say('backup.images')}` : null,
          onBackup && typeof record.detail === 'string' && record.detail !== '' ? h('div', { className: 'dshBackupModelDetail' }, record.detail) : null))
    }

    function installStyle() {
      if (typeof document === 'undefined' || document.getElementById(STYLE_ID) !== null) return () => {}
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = [
        '.dshBackupModel{--c:#d97706;display:grid;grid-template-columns:8px minmax(0,1fr);gap:8px;padding:2px 0;color:var(--dsw-alias-label-secondary);font-size:var(--dsh-content-font-size-secondary,13px);line-height:20px;overflow-wrap:anywhere}',
        '.dshBackupModel[data-to=main]{--c:#16a34a}',
        '.dshBackupModel strong{color:var(--dsw-alias-label-primary);font-weight:600}',
        '.dshBackupModelDot{width:8px;height:8px;margin-top:6px;border-radius:50%;background:var(--c)}',
        '.dshBackupModelDetail{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}',
      ].join('\n')
      document.head.append(style)
      return () => { style.remove() }
    }

    module.exports.inject = ['slots', 'locale', 'uiConversation']
    module.exports.apply = (ctx) => {
      ctx.effect(() => installStyle(), 'backup-model: styles')
      ctx.effect(() => ctx.locale.register(NS, dictionaries), 'backup-model: dictionaries')
      ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name: 'conversation.chat.node', key: KIND, locale: NS }, Notice))
      ctx.uiConversation.events.register(definition)
    }
    return module.exports
  },
})

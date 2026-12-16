/** View commands: fit, reload, Network mappings, view settings and video or image export. */

import * as vscode from 'vscode'

import { type Field, leaf, networkRole } from '../protocol/document.js'
import { settingsOf, viewId } from '../protocol/ids.js'
import { type Channel, CHANNELS, channelsFor, channelsOf, rangeOf } from '../protocol/mappings.js'
import { mappingOf, type Target } from '../protocol/menus.js'
import type { Summary } from '../protocol/messages.js'
import { TILTED } from '../protocol/settings.js'
import { askRange, type Commands, type Context } from './commands.js'
import { displayOf, setDisplay } from './settings.js'

export function registerDisplay({ studio, registrations, command, action, focus }: Commands) {
  /** The view a command acts on: its menu's view, else the active Network editor alone (title bar
   *  or Command Palette). */
  const canvasOf = (context: Context): { view?: Target['origin']; active: boolean } => {
    if (context.target) return { view: context.target.origin, active: false }
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input
    return input instanceof vscode.TabInputCustom && input.viewType === viewId('network')
      ? { view: 'network', active: true }
      : { active: false }
  }
  command('fitAll', (context) => {
    const { view, active } = canvasOf(context)
    action(context, 'fitAll', view, active)
  })
  command('reloadView', (context) => {
    context.session.retry()
    action(context, 'reloadView')
  })

  command('mappings', async (context) => {
    const { session } = context
    const { definition, counts } = await context.summary()
    const channel = await vscode.window.showQuickPick(
      (Object.keys(CHANNELS) as Channel[]).map((key) => {
        const mapping = session.mappings[key]
        return {
          label: CHANNELS[key].label,
          key,
          description: mapping ? mapping.table + ' ' + mapping.field : 'Unmapped',
        }
      }),
      { title: 'Network Mappings' },
    )
    if (!channel) return
    const choices = definition.tables.flatMap((table) => {
      if (
        !counts[table.name] ||
        networkRole(definition, table.name) !== CHANNELS[channel.key].placement
      )
        return []
      return table.fields
        .filter(
          (f) =>
            !f.name.startsWith('@studio.') &&
            (f.kind === 'number' ||
              (f.kind === 'sampled' &&
                session.results?.outputs.some(
                  (o) => o.table === table.name && o.field === f.name,
                ))),
        )
        .map((f) => ({
          label: table.label + ' ' + f.label,
          description: f.unit,
          field: { table: table.name, field: f.name },
        }))
    })
    const selected = await vscode.window.showQuickPick(
      [
        ...(channel.key === 'vertexColor' ? [{ label: 'Automatic', field: 'auto' as const }] : []),
        { label: 'Unmapped', field: undefined },
        ...choices,
      ],
      { title: channel.label, matchOnDescription: true },
    )
    if (!selected) return
    session.channel(channel.key, selected.field)
    const uri = vscode.Uri.parse(session.uri)
    if (channel.key === 'vertexHeight' && selected.field && displayOf(uri)['network.tilt'] === 0)
      await setDisplay(uri, 'network.tilt', TILTED)
  })
  command('scales', async (context) => {
    const { session } = context
    const { definition } = await context.summary()
    const choices = (Object.keys(CHANNELS) as Channel[]).flatMap((key) => {
      const mapping = session.mappings[key]
      if (!mapping || key === 'edgeDash') return []
      const field = definition.tables
        .find((t) => t.name === mapping.table)
        ?.fields.find((f) => f.name === mapping.field)
      if (field?.categories && CHANNELS[key].option === 'color') return []
      return [
        {
          label: CHANNELS[key].label,
          key,
          mapping,
          description: mapping.table + ' ' + mapping.field,
          detail: mapping.range?.join(' to ') ?? 'Automatic',
        },
      ]
    })
    if (!choices.length) throw Error('Map a numeric field to adjust its scale.')
    const selected = await vscode.window.showQuickPick(choices, { title: 'Network Scales' })
    if (!selected) return
    const range = await askRange(selected.label, selected.mapping.range, 'uses the recorded range')
    if (range !== undefined && session.mappings[selected.key] === selected.mapping)
      session.channel(selected.key, selected.mapping, range ?? undefined)
  })
  /** The field in context, if a Network channel can show it. */
  const mappable = ({ field, session }: Context, summary: Summary): Field => {
    if (!field || !mappingOf(summary, session.mappings, field).mappable)
      throw new Error('Choose a number field of a type the Network draws.')
    return field
  }
  command('mapTo', async (context) => {
    const { session } = context
    const summary = await context.summary()
    const field = mappable(context, summary)
    const { mappings } = session
    const current = channelsOf(mappings, field)
    const picked = await vscode.window.showQuickPick(
      channelsFor(networkRole(summary.definition, field.table)).map((channel) => ({
        label: CHANNELS[channel].label,
        channel,
        picked: current.includes(channel),
      })),
      { title: 'Map ' + leaf(field.field), canPickMany: true },
    )
    if (!picked) return
    const channels = picked.map(({ channel }) => channel)
    session.map(field, channels, rangeOf(mappings, field))
    // Height is only visible from the side, so tilt a flat Network as its Tilt button does.
    const uri = vscode.Uri.parse(session.uri)
    if (channels.includes('vertexHeight') && displayOf(uri)['network.tilt'] === 0)
      await setDisplay(uri, 'network.tilt', TILTED)
  })
  command('mappingRange', async (context) => {
    const { session } = context
    const field = mappable(context, await context.summary())
    const { mappings } = session
    const range = await askRange(
      'Mapping Range of ' + leaf(field.field),
      rangeOf(mappings, field),
      'measures the values shown',
    )
    if (range !== undefined) session.map(field, channelsOf(mappings, field), range ?? undefined)
  })
  command('removeMapping', ({ session, field }) => {
    if (field) session.map(field, [])
  })

  for (const [id, category] of [
    ['networkSettings', 'network'],
    ['monitorSettings', 'monitor'],
    ['exportSettings', 'export'],
  ] as const)
    registrations.push(
      studio.command(id, () =>
        vscode.commands.executeCommand('workbench.action.openSettings', settingsOf(category)),
      ),
    )
  // Shows the Export view, ready to export a video.
  command('exportVideo', async (context) => {
    await focus(context.session, 'export')
    action(context, 'exportVideo', 'export')
  })
  // The Network's title bar passes its file and a menu its target; the Monitor's title bar passes
  // nothing, which is why the Command Palette hides this command.
  command('exportImage', (context, value) => {
    const { view, active } =
      value instanceof vscode.Uri || context.target
        ? canvasOf(context)
        : { view: 'monitor' as const, active: false }
    action(context, 'exportImage', view, active)
  })
}

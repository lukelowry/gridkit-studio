/** Native column, sort and filter actions for the Data panel. */

import * as vscode from 'vscode'

import { columnKey, dataTypes, shownColumns, shownType, tableFields } from '../protocol/cells.js'
import { fieldDefinition, leaf, tableDefinition, tableLabel } from '../protocol/document.js'
import type { Summary } from '../protocol/messages.js'
import type { Commands, Context } from './commands.js'

export function registerData({ command, studio, valuesOf }: Commands) {
  const shownTypeOf = ({ session }: Context, summary: Summary) => {
    const type = shownType(summary, session.table)
    if (!type || !tableDefinition(summary.definition, type))
      throw new Error('This case has no elements to show.')
    return type
  }
  command('chooseElementType', async (context) => {
    const { session } = context
    const summary = await context.summary()
    const section = session.table.section
    const current = shownTypeOf(context, summary)
    const items = dataTypes(summary, section).map(({ name, label }) => {
      const count = summary.counts[name]!
      const rows = count.toLocaleString() + (count === 1 ? ' row' : ' rows')
      return { label, type: name, description: name === current ? rows + ' (current)' : rows }
    })
    const choice = await vscode.window.showQuickPick(items, {
      title: 'Element type',
      placeHolder: section === 'state' ? 'Choose a state table' : 'Choose a model table',
    })
    if (!choice || choice.type === current) return
    const file = studio.files.get(session.uri)
    if (
      studio.get(session.uri) !== session ||
      file?.stale ||
      file?.summary !== summary ||
      session.table.section !== section
    )
      return
    session.setTable({ type: choice.type })
  })
  command('chooseColumns', async (context) => {
    const { session } = context
    const summary = await context.summary()
    const { definition } = summary
    const { table } = session
    const type = shownTypeOf(context, summary)
    const visible = shownColumns(summary, table, type)
    const selected = await vscode.window.showQuickPick(
      tableFields(summary, type, table.section).map((field) => {
        const group = field.includes('.') ? field.slice(0, field.indexOf('.')) : ''
        const unit = fieldDefinition(definition, type, field)?.unit
        return {
          label: leaf(field),
          description: [group, unit && `[${unit}]`].filter(Boolean).join(' '),
          field,
          picked: visible.includes(field),
        }
      }),
      { title: tableLabel(definition, type) + ' columns', canPickMany: true },
    )
    if (selected)
      session.setTable({
        columns: { ...table.columns, [columnKey(table, type)]: selected.map((item) => item.field) },
      })
  })
  command('resetColumns', async (context) => {
    const { session } = context
    const { table } = session
    const type = shownTypeOf(context, await context.summary())
    if (table.columns?.[columnKey(table, type)])
      session.setTable({
        columns: Object.fromEntries(
          Object.entries(table.columns).filter(([each]) => each !== columnKey(table, type)),
        ),
      })
  })
  command('hideColumn', async (context) => {
    const { session, field } = context
    const summary = await context.summary()
    const type = shownTypeOf(context, summary)
    const { table } = session
    session.setTable({
      columns: {
        ...table.columns,
        [columnKey(table, type)]: shownColumns(summary, table, type).filter(
          (each) => each !== field?.field,
        ),
      },
    })
  })
  for (const [id, direction] of [
    ['sortAscending', 'ascending'],
    ['sortDescending', 'descending'],
  ] as const)
    command(id, ({ session, field }) => {
      if (field) session.setTable({ order: { field: field.field, direction } })
    })
  command('clearSort', ({ session }) => session.setTable({ order: undefined }))
  command('filterToValue', async (context) => {
    const { session, element, field } = context
    if (!element || !field) return
    const summary = await context.summary()
    const value = (await valuesOf(summary, field.table, [field.field], element.id))[field.field]
    if (typeof value !== 'number' && typeof value !== 'string' && typeof value !== 'boolean')
      throw new Error(leaf(field.field) + ' holds no single value to filter by.')
    session.setTable({ type: field.table, equal: { field: field.field, value } })
  })
  command('clearFilter', ({ session }) => session.setTable({ equal: undefined }))
}

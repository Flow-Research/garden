import { DndContext } from '@dnd-kit/core'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { ViewStoreProvider } from '@garden/app-state/issues/stores/view-store-context'
import { createIssueViewStore } from '@garden/app-state/issues/stores/view-store'
import { BoardColumn } from './board-column'

const store = createIssueViewStore('board_column_test_view')

function renderColumn(canHide: boolean) {
  return render(
    <ViewStoreProvider store={store}>
      <DndContext>
        <BoardColumn
          canHide={canHide}
          issueIds={[]}
          issueMap={new Map()}
          status="todo"
        />
      </DndContext>
    </ViewStoreProvider>,
  )
}

describe('BoardColumn hide control', () => {
  beforeEach(() => {
    store.getState().clearFilters()
  })

  it('hides the column while others stay visible', () => {
    renderColumn(true)
    fireEvent.click(screen.getByRole('button', { name: 'Hide Todo column' }))
    expect(store.getState().statusFilters).not.toContain('todo')
    expect(store.getState().statusFilters.length).toBeGreaterThan(0)
  })

  it('keeps the last visible column from being hidden', () => {
    store.setState({ statusFilters: ['todo'] })
    renderColumn(false)

    const hide = screen.getByRole('button', { name: 'Hide Todo column' })
    expect(hide).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(hide)
    expect(store.getState().statusFilters).toEqual(['todo'])
  })

  it('never empties a selected status filter from the store', () => {
    // An empty filter means every status, which would undo the hide.
    store.setState({ statusFilters: ['todo'] })
    store.getState().hideStatus('todo')
    expect(store.getState().statusFilters).toEqual(['todo'])
  })
})

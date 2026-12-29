import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'

export type SetupMode = 'personal' | 'enterprise'

/**
 * Screens of the workspace setup flow, in order. Enterprise runs all of them;
 * personal skips the admin and invite screens. `connect` sits before the admin
 * screen so people add their apps before entering the workspace (Penpot
 * Onboarding page, comment #59).
 */
export type SetupStep = 'start' | 'create' | 'connect' | 'admin' | 'invite'

type WorkspaceSetupState = {
  /** True once the flow is under way (always shown while there is no workspace). */
  open: boolean
  step: SetupStep
  mode: SetupMode | null
  /** The workspace created by this run, once the create screen succeeds. */
  workspaceId: string | null
  /** Opens the flow at the start screen, e.g. from "New workspace". */
  begin: () => void
  chooseMode: (mode: SetupMode) => void
  goTo: (step: SetupStep) => void
  workspaceCreated: (workspaceId: string) => void
  /** Closes the flow and resets it. */
  close: () => void
}

const initial = {
  open: false,
  step: 'start' as SetupStep,
  mode: null,
  workspaceId: null,
}

/**
 * Setup state lives outside React: creating the workspace navigates and can
 * remount the shell, and connecting GitHub or Discord leaves the page for the
 * provider and comes back. Session storage keeps the run across both.
 */
export const useWorkspaceSetupStore = create<WorkspaceSetupState>()(
  persist(
    (set) => ({
      ...initial,
      begin: () => set({ ...initial, open: true }),
      chooseMode: (mode) => set({ mode, step: 'create', open: true }),
      goTo: (step) => set({ step }),
      workspaceCreated: (workspaceId) =>
        set({ workspaceId, step: 'connect', open: true }),
      close: () => set(initial),
    }),
    {
      name: 'garden-workspace-setup',
      storage: createJSONStorage(() => sessionStorage),
      // Zustand uses getInitialState for SSR and reads the persisted client
      // snapshot on subscription, even if the setup host initially renders null.
      partialize: ({ open, step, mode, workspaceId }) => ({
        open,
        step,
        mode,
        workspaceId,
      }),
    },
  ),
)

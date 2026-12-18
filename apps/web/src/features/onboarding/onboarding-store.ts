import { create } from 'zustand'

type OnboardingState = {
  open: boolean
  /** Name of the workspace that was just created, for the welcome copy. */
  workspaceName: string | null
  start: (workspaceName: string) => void
  close: () => void
}

/**
 * Holds whether the post-create onboarding modal is showing. It lives in a
 * store, not AppShell state, because creating a workspace navigates to
 * `/home?workspace_id=…` and reloads the auth boundary, which can remount the
 * shell and would drop local state.
 */
export const useOnboardingStore = create<OnboardingState>((set) => ({
  open: false,
  workspaceName: null,
  start: (workspaceName) => set({ open: true, workspaceName }),
  close: () => set({ open: false, workspaceName: null }),
}))

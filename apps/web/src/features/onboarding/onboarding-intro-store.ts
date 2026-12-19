import { create } from 'zustand'

type OnboardingIntroState = {
  open: boolean
  start: () => void
  close: () => void
}

/**
 * Holds whether the onboarding intro is showing. It lives in a store, not
 * AppShell state, because creating a workspace navigates to
 * `/home?workspace_id=…` and reloads the auth boundary, which can remount the
 * shell and would drop local state.
 */
export const useOnboardingIntroStore = create<OnboardingIntroState>((set) => ({
  open: false,
  start: () => set({ open: true }),
  close: () => set({ open: false }),
}))

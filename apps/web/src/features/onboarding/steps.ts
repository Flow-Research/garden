export type OnboardingStep = {
  id: string
  title: string
  description: string
  /** GIF shown on the right. Leave `src` empty until the asset exists. */
  media: {
    src: string | null
    alt: string
  }
}

// Placeholder copy and media: replace with the final design specs.
export const onboardingSteps: OnboardingStep[] = [
  {
    id: 'welcome',
    title: 'Welcome to your workspace',
    description: 'A short intro to what Garden does for your team.',
    media: { src: null, alt: '' },
  },
  {
    id: 'agents',
    title: 'Meet your agents',
    description: 'How agents pick up tasks and work alongside you.',
    media: { src: null, alt: '' },
  },
  {
    id: 'invite',
    title: 'Bring in your team',
    description: 'Invite teammates so everyone works in one place.',
    media: { src: null, alt: '' },
  },
]

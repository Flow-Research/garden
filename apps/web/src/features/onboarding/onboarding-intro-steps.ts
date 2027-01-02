import {
  ChatCircleDotsIcon,
  FinnTheHumanIcon,
  LightningIcon,
  PlugsIcon,
  type IntroIcon,
} from './onboarding-intro-icons'

export type OnboardingIntroStep = {
  id: string
  icon: IntroIcon
  title: string
  description: string
  /** GIF shown in the right panel. `src` stays null until the asset exists. */
  media: {
    src: string | null
    alt: string
  }
}

/** Feature screens, from the Penpot Onboarding_Intro component (variants One–Four). */
export const onboardingIntroSteps: OnboardingIntroStep[] = [
  {
    id: 'chats',
    icon: ChatCircleDotsIcon,
    title: 'Chats',
    description:
      'Ideate, draft emails, or debug code. Search the web, gather information, and get instant answers.',
    media: { src: null, alt: '' },
  },
  {
    id: 'agents',
    icon: FinnTheHumanIcon,
    title: 'Agents',
    description:
      'Build task-specific agents, attach relevant knowledge, and share them with your team.',
    media: { src: null, alt: '' },
  },
  {
    id: 'workflows',
    icon: LightningIcon,
    title: 'Workflows',
    description:
      'Set up your automation rules and streamline how your team moves projects forward.',
    media: { src: null, alt: '' },
  },
  {
    id: 'connections',
    icon: PlugsIcon,
    title: 'Connections',
    description:
      'Connect with colleagues and external partners to start collaborating.',
    media: { src: null, alt: '' },
  },
]

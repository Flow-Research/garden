import { NAV_ITEMS } from '@/features/navigation/nav-items'

/**
 * One stop of the product tour. A stop with a `navId` opens that sidebar
 * surface and points at its sidebar item; a stop without one is a centered
 * message over the current page.
 */
export type TourStop = {
  navId?: string
  title: string
  description: string
}

/** Ordered product tour: welcome, one stop per sidebar surface, then a close. */
export const TOUR_STOPS: TourStop[] = [
  {
    title: 'Welcome to Garden',
    description:
      'Garden is a workspace where people and AI agents share the work. This short tour visits each part of it.',
  },
  {
    navId: 'home',
    title: 'Home',
    description:
      'Your workspace at a glance: task progress, recent activity, agents, and connections.',
  },
  {
    navId: 'chats',
    title: 'Chats',
    description:
      'Talk with your agents. Ask questions, draft documents, or hand off work.',
  },
  {
    navId: 'tasks',
    title: 'Tasks',
    description:
      'Track work and assign it to a person or an agent. Agent runs report back here.',
  },
  {
    navId: 'files',
    title: 'Files & Folders',
    description:
      'Upload files and organize them in folders that your agents can read.',
  },
  {
    navId: 'inbox',
    title: 'Inbox',
    description:
      'Approvals, mentions, blockers, and failures that need you land here.',
  },
  {
    navId: 'automations',
    title: 'Workflows',
    description:
      'Automate recurring work on a schedule, a webhook, or on demand.',
  },
  {
    navId: 'agents',
    title: 'Agents',
    description:
      "Create agents and set each one's persona, configuration, and permissions.",
  },
  {
    navId: 'skills',
    title: 'Skills',
    description:
      'Write reusable instructions once and assign them to the agents that need them.',
  },
  {
    navId: 'connections',
    title: 'Connectors',
    description:
      'Connect the tools your team uses so agents can work in them, with approval where you want it.',
  },
  {
    navId: 'teams',
    title: 'Teams',
    description: 'Organize people into Teams and follow the work each Team owns.',
  },
  {
    title: "You're ready",
    description:
      'Press ⌘K (Ctrl+K on Windows) to search anything from any page.',
  },
]

/** Route a stop opens, from the sidebar config; null for centered stops. */
export function tourStopRoute(stop: TourStop): string | null {
  if (!stop.navId) return null
  return NAV_ITEMS.find((item) => item.id === stop.navId)?.to ?? null
}

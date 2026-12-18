import type { QueryKey } from '@tanstack/react-query'
import { NAV_ITEMS } from '@/features/navigation/nav-items'
import { executorRegistryKeys } from '@/features/connections/queries'
import {
  connectionListOptions,
  skillListOptions,
} from '@/lib/workspace/queries'

/** Query keys a page control renders from, for a workspace. */
type TourQueryKeys = (workspaceId: string) => readonly QueryKey[]

/** A control on a surface page, found by its `data-tour` attribute. */
export type TourHighlight = {
  anchor: string
  title: string
  description: string
  /**
   * Queries the control renders from. While one is fetching, the tour keeps
   * waiting for the control instead of treating its absence as "nothing to
   * show".
   */
  awaitsQueries?: TourQueryKeys
}

/**
 * One stop of the product tour. A stop with a `navId` opens that sidebar
 * surface, points at its sidebar item, then at each highlight on the page.
 * A stop without one is a centered message over the current page.
 */
export type TourStop = {
  navId?: string
  title: string
  description: string
  highlights?: TourHighlight[]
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
    highlights: [
      {
        anchor: 'chat-composer',
        title: 'Ask an agent',
        description:
          'Type a request, attach files, or pick tools. The agent answers here and can act for you.',
      },
      {
        anchor: 'chat-connect-apps',
        title: 'Connect your apps',
        description:
          'Connect the apps you work in so the agent can read and act in them, without leaving chat.',
        // ComposerConnectApps renders nothing until both of these arrive.
        awaitsQueries: (workspaceId) => [
          connectionListOptions(workspaceId).queryKey,
          executorRegistryKeys.featured(),
        ],
      },
    ],
  },
  {
    navId: 'tasks',
    title: 'Tasks',
    description:
      'Track work and assign it to a person or an agent. Agent runs report back here.',
    highlights: [
      {
        anchor: 'tasks-new',
        title: 'Create a task',
        description: 'Describe the work and assign it to a person or an agent.',
      },
    ],
  },
  {
    navId: 'files',
    title: 'Files & Folders',
    description:
      'Upload files and organize them in folders that your agents can read.',
    highlights: [
      {
        anchor: 'files-upload',
        title: 'Add files',
        description:
          'Click or drop documents here. Agents use them as context for your work.',
      },
    ],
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
    highlights: [
      {
        anchor: 'workflows-new',
        title: 'Create a workflow',
        description: 'Tell an agent what to do and when it should run.',
      },
    ],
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
    highlights: [
      {
        anchor: 'skills-add',
        title: 'Add a skill',
        description: 'Browse community skills or write your own.',
        // The Skills page shows a skeleton until the library loads.
        awaitsQueries: (workspaceId) => [
          skillListOptions(workspaceId).queryKey,
        ],
      },
    ],
  },
  {
    navId: 'connections',
    title: 'Connectors',
    description:
      'Connect the tools your team uses so agents can work in them, with approval where you want it.',
    highlights: [
      {
        anchor: 'connectors-search',
        title: 'Find an integration',
        description:
          'Search the catalog and connect an app for yourself or for the whole workspace.',
      },
    ],
  },
  {
    navId: 'teams',
    title: 'Teams',
    description:
      'Organize people into Teams and follow the work each Team owns.',
    highlights: [
      {
        anchor: 'teams-create',
        title: 'Create a Team',
        description: 'Name a Team and add its members.',
      },
    ],
  },
  {
    title: "You're ready",
    description:
      'Press ⌘K (Ctrl+K on Windows) to search anything from any page.',
  },
]

/** One driver.js step, flattened from the stops. */
export type TourStep = {
  /** Route the step's page lives on; null keeps the current page. */
  route: string | null
  /** `data-nav-id` for a sidebar item, or `data-tour` for a page control. */
  target: { navId: string } | { anchor: string } | null
  title: string
  description: string
  awaitsQueries?: TourQueryKeys
}

/** Flattens the stops into the step sequence driver.js walks. */
export function tourSteps(stops: TourStop[] = TOUR_STOPS): TourStep[] {
  return stops.flatMap((stop) => {
    const route = stop.navId
      ? (NAV_ITEMS.find((item) => item.id === stop.navId)?.to ?? null)
      : null
    const main: TourStep = {
      route,
      target: stop.navId ? { navId: stop.navId } : null,
      title: stop.title,
      description: stop.description,
    }
    const highlights = (stop.highlights ?? []).map(
      (highlight): TourStep => ({
        route,
        target: { anchor: highlight.anchor },
        title: highlight.title,
        description: highlight.description,
        awaitsQueries: highlight.awaitsQueries,
      }),
    )
    return [main, ...highlights]
  })
}

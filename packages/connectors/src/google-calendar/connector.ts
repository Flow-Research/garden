import { defineConnector } from '../sdk.ts'

const calendarReadonlyScope =
  'https://www.googleapis.com/auth/calendar.readonly'
const calendarEventsScope = 'https://www.googleapis.com/auth/calendar.events'

export default defineConnector({
  id: 'google-calendar',
  label: 'Google Calendar',
  description: 'Read and manage calendar events through Google Calendar MCP.',
  capabilities: [
    'read calendar events and availability',
    'create and update events',
    'delete events',
  ],
  icon: './icon.svg',
  executorSlug: 'google_calendar',
  upstream: {
    mcpServerUrl: 'https://calendarmcp.googleapis.com/mcp/v1',
    transport: 'streamable-http',
  },
  oauth: {
    kind: 'oauth',
    providerId: 'google-calendar',
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: [calendarReadonlyScope, calendarEventsScope],
    apiHosts: ['calendarmcp.googleapis.com', 'www.googleapis.com'],
  },
  tools: {
    'calendar.calendars.get': {
      riskClass: 'read',
      requiredScopes: [calendarReadonlyScope],
    },
    'calendar.calendarList.list': {
      riskClass: 'read',
      requiredScopes: [calendarReadonlyScope],
    },
    'calendar.calendarList.get': {
      riskClass: 'read',
      requiredScopes: [calendarReadonlyScope],
    },
    'calendar.freebusy.query': {
      riskClass: 'read',
      requiredScopes: [calendarReadonlyScope],
    },
    'calendar.events.instances': {
      riskClass: 'read',
      requiredScopes: [calendarReadonlyScope],
    },
    'calendar.events.list': {
      riskClass: 'read',
      requiredScopes: [calendarReadonlyScope],
    },
    'calendar.events.get': {
      riskClass: 'read',
      requiredScopes: [calendarReadonlyScope],
    },
    'calendar.events.insert': {
      riskClass: 'write',
      requiredScopes: [calendarEventsScope],
    },
    'calendar.events.patch': {
      riskClass: 'write',
      requiredScopes: [calendarEventsScope],
    },
    'calendar.events.delete': {
      riskClass: 'destructive',
      requiredScopes: [calendarEventsScope],
    },
    // Friendly-name aliases that the sync might produce
    list_events: {
      riskClass: 'read',
      requiredScopes: [calendarReadonlyScope],
    },
    get_event: {
      riskClass: 'read',
      requiredScopes: [calendarReadonlyScope],
    },
    create_event: {
      riskClass: 'write',
      requiredScopes: [calendarEventsScope],
    },
    update_event: {
      riskClass: 'write',
      requiredScopes: [calendarEventsScope],
    },
    delete_event: {
      riskClass: 'destructive',
      requiredScopes: [calendarEventsScope],
    },
  },
})

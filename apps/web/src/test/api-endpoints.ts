import { GardenApi } from '@/lib/api/garden-api-contract'
import type { HttpMethod, ServerRoute } from '@/test/route-handler'

const METHODS: readonly HttpMethod[] = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
]

/** Hosts every endpoint of the Effect `GardenApi` contract. */
const CONTRACT_HOST = '/api/$'

export type ApiEndpoint = { route: ServerRoute; method: HttpMethod }

// Same rule as the TanStack route generator: a `-` prefix is not a route.
const routeModules = import.meta.glob<ServerRoute>(
  ['../routes/api/**/*.{ts,tsx}', '!**/-*', '!**/-*/**'],
  { eager: true, import: 'Route' },
)

function methodFrom(value: string, path: string): HttpMethod {
  const method = METHODS.find((known) => known === value)
  if (!method) throw new Error(`Unknown method ${value} on ${path}`)
  return method
}

function routePath(file: string): string {
  return file
    .replace(/^\.\.\/routes/, '')
    .replace(/\.tsx?$/, '')
    .replace(/\/route$/, '')
}

function discoverEndpoints(): Map<string, ApiEndpoint> {
  const endpoints = new Map<string, ApiEndpoint>()
  for (const [file, route] of Object.entries(routeModules)) {
    const path = routePath(file)
    const handlers = route.options.server?.handlers
    if (!handlers || typeof handlers !== 'object') {
      throw new Error(`Cannot read the server handlers of ${path}`)
    }
    if (path === CONTRACT_HOST) {
      for (const group of Object.values(GardenApi.groups)) {
        for (const endpoint of Object.values(group.endpoints)) {
          const endpointPath = endpoint.path.replaceAll(':', '$')
          const method = methodFrom(endpoint.method, endpointPath)
          endpoints.set(`${method} ${endpointPath}`, { route, method })
        }
      }
      continue
    }
    for (const key of Object.keys(handlers)) {
      const method = methodFrom(key, path)
      endpoints.set(`${method} ${path}`, { route, method })
    }
  }
  return endpoints
}

/**
 * Every method of every API route, keyed like `GET /api/teams/$teamId`. Read
 * from the loaded route modules and the Effect contract, so a new route
 * appears here without being registered.
 */
export const apiEndpoints: ReadonlyMap<string, ApiEndpoint> =
  discoverEndpoints()

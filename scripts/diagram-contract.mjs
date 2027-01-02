import { watchFailures } from './watch-contract.mjs'

/**
 * Return a failure for each diagram whose watched paths changed in a PR
 * without the diagram changing or the body excusing it by name. `manifest` is
 * the parsed docs/diagrams/manifest.json.
 */
export function diagramFailures({ files, body, manifest }) {
  return watchFailures({
    files,
    body,
    entries: manifest.diagrams,
    label: 'Diagrams',
    noun: 'diagram',
    pathFor: (name) => `docs/diagrams/${name}.drawio.svg`,
    updateHint: (path) => ` (pnpm diagrams:export ${path})`,
  })
}

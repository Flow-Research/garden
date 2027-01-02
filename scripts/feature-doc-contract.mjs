import { watchFailures } from './watch-contract.mjs'

/**
 * Return a failure for each feature doc whose watched code changed in a PR
 * without the doc changing or the body excusing it with
 * `Docs: not affected (<name>) — <reason>`. `manifest` is the parsed
 * docs/concepts/features/manifest.json.
 */
export function featureDocFailures({ files, body, manifest }) {
  return watchFailures({
    files,
    body,
    entries: manifest.docs,
    label: 'Docs',
    noun: 'feature doc',
    pathFor: (name) => `docs/concepts/features/${name}.md`,
  })
}

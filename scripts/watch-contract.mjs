/**
 * Shared rule behind the diagram and feature-doc contracts: when a PR changes
 * a watched path, it must also change the document that watches it, or excuse
 * that document by name with a `<Label>: not affected (<name>) — <reason>` line.
 *
 * `entries` maps a document name to `{ watches }`. A watch ending in `/`
 * matches every file below it.
 */
export function watchFailures({
  files,
  body,
  entries,
  label,
  noun,
  pathFor,
  updateHint = () => '',
}) {
  // Anchored to the line start so the PR template's own checkbox text, which
  // quotes the phrase mid-sentence, does not count as an excuse.
  const excuse = new RegExp(
    `^\\s*(?:[-*]\\s+)?${label}:\\s*not affected\\s*\\(([a-z0-9-]+)\\)(.*)$`,
    'i',
  )
  const excused = new Set()
  for (const line of body.split(/\r?\n/)) {
    const match = excuse.exec(line)
    if (match && /[\p{L}\p{N}]/u.test(match[2])) excused.add(match[1])
  }

  const failures = []
  for (const [name, { watches }] of Object.entries(entries ?? {})) {
    const path = pathFor(name)
    if (files.includes(path) || excused.has(name)) continue

    const matched = files.find((file) =>
      watches.some(
        (watch) =>
          file === watch || (watch.endsWith('/') && file.startsWith(watch)),
      ),
    )
    if (!matched) continue

    failures.push(
      `${matched} is watched by the ${name} ${noun}; update ${path}${updateHint(path)} or add "${label}: not affected (${name}) — <reason>" to the PR body`,
    )
  }
  return failures
}

/**
 * Validates an optional credential pair before Alchemy plans any resources.
 * Effect's `Config.redacted` validates that a key resolves to a string, but it
 * does not express cross-key constraints or reject whitespace-only strings.
 * Returning `false` means both values are absent; every other invalid shape
 * fails the deployment before Cloudflare receives a Worker upload.
 */
export function optionalCredentialPairIsConfigured(
  env,
  clientId,
  clientSecret,
) {
  const values = [clientId, clientSecret].map((name) => env[name])
  const present = values.map(
    (value) => typeof value === 'string' && value.trim().length > 0,
  )
  const defined = values.map((value) => value !== undefined)

  if (defined.some(Boolean) && !present.every(Boolean)) {
    throw new Error(
      `${clientId} and ${clientSecret} must both be non-empty when configured`,
    )
  }

  return present.every(Boolean)
}

/**
 * Validates that Discord credentials are all present and non-empty when any
 * has a value. Discord has three independent bindings (one plain var, two
 * secrets), so the pair-oriented check in optionalCredentialPairIsConfigured
 * does not cover them. Absent values and exactly empty strings are the
 * placeholders copied from `.env.example`, so an all-empty set is unconfigured.
 * Whitespace-only values are not placeholders: Alchemy's truthiness filters
 * bind them, so they count as configured and fail here unless all three are
 * non-empty.
 */
export function validateOptionalDiscordCredentials(env) {
  const names = [
    'DISCORD_CLIENT_ID',
    'DISCORD_CLIENT_SECRET',
    'DISCORD_BOT_TOKEN',
  ]
  const values = names.map((name) => env[name])
  const present = values.map(
    (value) => typeof value === 'string' && value.trim().length > 0,
  )
  const configured = values.map(
    (value) => typeof value === 'string' && value !== '',
  )

  if (configured.some(Boolean) && !present.every(Boolean)) {
    const missing = names.filter((_, i) => !present[i])
    throw new Error(
      `Discord credentials are partially configured. ` +
        `${missing.join(', ')} must be set (and non-empty) ` +
        `when any Discord binding is provided.`,
    )
  }
}

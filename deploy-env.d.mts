export function optionalCredentialPairIsConfigured(
  env: Record<string, string | undefined>,
  clientId: string,
  clientSecret: string,
): boolean

export function validateOptionalDiscordCredentials(
  env: Record<string, string | undefined>,
): void

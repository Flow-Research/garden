import { useState } from 'react'
import { Option } from 'effect'
import { Plug } from 'lucide-react'

export function ProviderIcon({
  icon,
  className,
  loading = 'lazy',
}: {
  icon: Option.Option<string>
  className?: string
  /** `eager` inside scrolling popups, where lazy loading lags the scroll. */
  loading?: 'lazy' | 'eager'
}) {
  const [failed, setFailed] = useState(false)
  if (Option.isNone(icon) || failed) {
    return <Plug className={className} aria-hidden="true" />
  }
  return (
    <img
      src={icon.value}
      alt=""
      loading={loading}
      className={className}
      onError={() => setFailed(true)}
    />
  )
}

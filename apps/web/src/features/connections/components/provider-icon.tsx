import { useCallback, useState } from 'react'
import { Option } from 'effect'
import { Plug } from 'lucide-react'

export function ProviderIcon({
  icon,
  className,
}: {
  icon: Option.Option<string>
  className?: string
}) {
  const [failed, setFailed] = useState(false)
  if (Option.isNone(icon) || failed) {
    return <Plug className={className} aria-hidden="true" />
  }
  return (
    <img
      src={icon.value}
      alt=""
      loading="lazy"
      className={className}
      onError={() => setFailed(true)}
    />
  )
}

const logoImages = new Map<string, HTMLImageElement>()
const failedLogos = new Set<string>()

/**
 * Starts (or reuses) the download of a provider logo. Shared by
 * `ProviderLogoBitmap` and callers that want logos ready before they render.
 */
export function loadProviderLogo(url: string): HTMLImageElement {
  const cached = logoImages.get(url)
  if (cached) return cached
  const image = new Image()
  image.decoding = 'async'
  image.addEventListener('error', () => failedLogos.add(url), { once: true })
  image.src = url
  logoImages.set(url, image)
  return image
}

function drawContained(
  canvas: HTMLCanvasElement,
  image: HTMLImageElement,
  size: number,
) {
  const scale = window.devicePixelRatio || 1
  const side = Math.round(size * scale)
  canvas.width = side
  canvas.height = side
  // `willReadFrequently` keeps the canvas in software, painted with the rest
  // of the row. An accelerated canvas becomes its own compositor layer, and a
  // list of them painted only the logos while scrolling.
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) return
  // SVGs without intrinsic dimensions report 0; fill the box for those.
  const width = image.naturalWidth || side
  const height = image.naturalHeight || side
  const fit = Math.min(side / width, side / height)
  context.drawImage(
    image,
    (side - width * fit) / 2,
    (side - height * fit) / 2,
    width * fit,
    height * fit,
  )
}

/**
 * A provider logo drawn once into a canvas at its display size.
 *
 * For long scrolling lists. Catalog logos are remote SVGs and oversized
 * bitmaps (up to ~600px); as `<img>`, Chromium re-renders each one for every
 * raster tile, and in a scrolling sheet rows painted blank until raster
 * caught up. A canvas is a plain bitmap to the compositor. Drawing a
 * cross-origin image only taints the canvas, which matters for reading pixels
 * back, not for showing them, so hosts without CORS still work.
 */
export function ProviderLogoBitmap({
  icon,
  size,
  className,
}: {
  icon: Option.Option<string>
  /** Rendered size in CSS pixels. */
  size: number
  className?: string
}) {
  const [failed, setFailed] = useState(false)
  const url = Option.getOrNull(icon)

  const attach = useCallback(
    (canvas: HTMLCanvasElement | null) => {
      if (canvas === null || url === null) return
      const image = loadProviderLogo(url)
      if (failedLogos.has(url)) {
        setFailed(true)
        return
      }
      if (image.complete) {
        drawContained(canvas, image, size)
        return
      }
      const onLoad = () => drawContained(canvas, image, size)
      const onError = () => setFailed(true)
      image.addEventListener('load', onLoad, { once: true })
      image.addEventListener('error', onError, { once: true })
      return () => {
        image.removeEventListener('load', onLoad)
        image.removeEventListener('error', onError)
      }
    },
    [url, size],
  )

  if (url === null || failed) {
    return (
      <Plug
        className={className}
        style={{ width: size, height: size }}
        aria-hidden="true"
      />
    )
  }
  return (
    <canvas
      ref={attach}
      aria-hidden="true"
      className={className}
      style={{ width: size, height: size }}
    />
  )
}

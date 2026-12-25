import { useEffect, useState } from 'react'

interface PosterProps {
  src?: string
  name: string
  className?: string
}

/**
 * 海報圖。第三方站點的圖床經常掛，必須給失敗兜底，
 * 否則海報牆會出現一片破圖。
 */
export function Poster({ src, name, className = '' }: PosterProps): JSX.Element {
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setFailed(false)
  }, [src])

  const usable = Boolean(src) && !failed

  return (
    <div className={`poster ${className}`}>
      {usable ? (
        <img src={src} alt="" loading="lazy" draggable={false} onError={() => setFailed(true)} />
      ) : (
        <span className="poster-fallback">{(name || '?').trim().slice(0, 1)}</span>
      )}
    </div>
  )
}

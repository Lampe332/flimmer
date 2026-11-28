import { useI18n } from '../i18n'
import type { Item } from '../lib/api'
import { useToggleLike } from '../lib/likes'

/** "Gefällt mir" as a round glass button: a liked title feeds the recommendations on Home. */
export default function LikeButton({ item }: { item: Item }) {
  const { liked, toggle } = useToggleLike(item)
  const { t } = useI18n()
  return (
    <button
      type="button"
      className={`btn-round like-btn${liked ? ' is-liked' : ''}`}
      aria-pressed={liked}
      aria-label={liked ? t('like.removeLabel', { title: item.title }) : t('like.addLabel', { title: item.title })}
      title={liked ? t('like.liked') : t('like.like')}
      onClick={toggle}
    >
      <svg viewBox="0 0 24 24" width={20} height={20} aria-hidden="true">
        <path d="M12 20.2s-7.4-4.5-9-9.3C2 7.6 4.1 4.3 7.5 4.3c2 0 3.5 1.1 4.5 2.7 1-1.6 2.5-2.7 4.5-2.7 3.4 0 5.5 3.3 4.5 6.6-1.6 4.8-9 9.3-9 9.3Z" />
      </svg>
    </button>
  )
}

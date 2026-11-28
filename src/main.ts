import { clearCardCache, handleLinkCard } from './cards'
import { invalidateToken } from './feishu/auth'
import { clearMentionCache, handleMentionContent, handleMentionSearch } from './mentions'
import { handleViewAction, handleViewData } from './views'

kettu.on('settings.changed', async ({ key }) => {
  if (key === 'edition' || key === 'appId' || key === 'appSecret') {
    await invalidateToken()
    clearCardCache()
    clearMentionCache()
    await kettu.call('status.set', null).catch(() => undefined)
  } else if (key === 'fetchSummary') {
    clearCardCache()
  }
})

kettu.on('link.card', (request) => handleLinkCard(request))
kettu.on('mention.search', (request) => handleMentionSearch(request))
kettu.on('mention.content', (request) => handleMentionContent(request))
kettu.on('view.data', (request) => handleViewData(request))
kettu.on('view.action', (request) => handleViewAction(request))

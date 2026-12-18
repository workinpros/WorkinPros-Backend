import assert from 'node:assert/strict'
import test from 'node:test'
import { googleAudienceIds, nativeGoogleConfigured } from './google'

test('googleAudienceIds includes web + mobile client IDs', () => {
  const ids = googleAudienceIds({
    GOOGLE_CLIENT_ID: 'web.apps.googleusercontent.com',
    GOOGLE_IOS_CLIENT_ID: 'ios.apps.googleusercontent.com',
    GOOGLE_ANDROID_CLIENT_ID: '  ',
  } as any)
  assert.deepEqual(ids, ['web.apps.googleusercontent.com', 'ios.apps.googleusercontent.com'])
})

test('nativeGoogleConfigured is true when any audience exists', () => {
  assert.equal(nativeGoogleConfigured({} as any), false)
  assert.equal(nativeGoogleConfigured({ GOOGLE_CLIENT_ID: 'web' } as any), true)
})

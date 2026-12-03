import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isSameOriginRequest } from '../src/util.js'

const headers = extra => ({ host: '127.0.0.1:56939', ...extra })

test('same-origin requests are accepted', () => {
  assert.equal(isSameOriginRequest(headers({ 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:56939' })), true)
  assert.equal(isSameOriginRequest(headers({})), true, 'no origin (direct navigation) is allowed')
})

test('cross-site requests are rejected', () => {
  assert.equal(isSameOriginRequest(headers({ 'sec-fetch-site': 'cross-site' })), false)
  assert.equal(
    isSameOriginRequest(headers({ origin: 'https://evil.example' })),
    false,
    'foreign Origin must be rejected even without sec-fetch-site',
  )
})

test('a mismatched port is rejected', () => {
  assert.equal(isSameOriginRequest(headers({ origin: 'http://127.0.0.1:9999' })), false)
})

test('a missing host cannot be trusted', () => {
  assert.equal(isSameOriginRequest({ origin: 'http://127.0.0.1:56939' }), false)
})

test('Fetch-style Headers objects work too', () => {
  const fetchHeaders = new Headers({ host: '127.0.0.1:56939', origin: 'http://127.0.0.1:56939' })
  assert.equal(isSameOriginRequest(fetchHeaders), true)
  const bad = new Headers({ host: '127.0.0.1:56939', 'sec-fetch-site': 'cross-site' })
  assert.equal(isSameOriginRequest(bad), false)
})

test('a malformed Origin is rejected instead of throwing', () => {
  assert.equal(isSameOriginRequest(headers({ origin: 'not a url' })), false)
})

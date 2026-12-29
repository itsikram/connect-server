// What the answer cache keeps. Run: node --test utils/cacheResponse.test.js
const test = require('node:test')
const assert = require('node:assert/strict')
const cache = require('./cache')
const { cacheResponse } = require('./cacheResponse')

const handler = cacheResponse({ ttl: 30, tags: ['Post'] })
const query = (text) => {
    const fields = {}
    for (const [name, value] of new URLSearchParams(text)) fields[name] = name in fields ? [].concat(fields[name], value) : value
    return fields
}

/** One request; `body` is what the route would answer. Gives 'HIT', 'MISS' or undefined (not kept). */
const ask = (address, { body = { ok: true }, profile = 'me', baseUrl = '/api/post' } = {}) => {
    const [path, search = ''] = address.split('?')
    const headers = {}
    const res = {
        statusCode: 200,
        set(name, value) { headers[name] = value; return this },
        type() { return this },
        status() { return this },
        send(text) { this.sent = text; return this },
        json(value) { this.sent = JSON.stringify(value); return this },
    }
    handler({ method: 'GET', baseUrl, path, query: query(search), profile: profile && { _id: profile } }, res, () => res.json(body))
    assert.ok(res.sent, 'always answered')
    return headers['X-Cache']
}
const twice = (address, options) => [ask(address, options), ask(address, options)].map(String).join(' ')

test.beforeEach(() => cache.clear())

test('the same request is answered from memory, for each person apart', () => {
    assert.equal(twice('/newsFeed?pageNumber=1'), 'MISS HIT')
    assert.equal(ask('/newsFeed?pageNumber=1', { profile: 'other' }), 'MISS')
    assert.equal(ask('/newsFeed?pageNumber=2'), 'MISS')
    assert.equal(ask('/newsFeed?pageNumber=1', { profile: null }), 'MISS')
})

test('another spelling of an address is not another copy', () => {
    assert.equal(ask('/posts?page=1&limit=10'), 'MISS')
    for (const same of ['/posts?limit=10&page=1', '/Posts?page=1&limit=10', '/posts/?page=1&limit=10']) assert.equal(ask(same), 'HIT', same)
})

test('unknown, repeated and very long fields are answered but not kept', () => {
    for (const address of ['/posts?x=1', '/posts?page=1&page=2', `/posts?input=${'a'.repeat(101)}`]) assert.equal(twice(address), 'undefined undefined', address)
    assert.equal(cache.cacheStats().entries, 0)
})

test('all answers together have an end, and the newest stay', () => {
    const body = 'a'.repeat(500 * 1024) // counts as 1 MB
    for (let page = 1; page <= 150; page += 1) ask(`/posts?page=${page}`, { body })
    const { entries } = cache.cacheStats()
    assert.ok(entries >= 85 && entries <= 101, `${entries} kept`)
    assert.equal(ask('/posts?page=150', { body }), 'HIT')
    assert.equal(ask('/posts?page=1', { body }), 'MISS')
})

test('a very big answer is not kept', () => {
    assert.equal(twice('/posts?page=1', { body: 'a'.repeat(1100 * 1024) }), 'MISS MISS')
})

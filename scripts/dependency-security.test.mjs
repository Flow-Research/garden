import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { fromJSON, toJSON, toJSONAsync, createPlugin } from 'seroval'

const require = createRequire(import.meta.url)
const proxyaddr = require('proxy-addr')
const { quote } = require('shell-quote')
const protobuf = createRequire(require.resolve('onnx-proto'))('protobufjs')

test('the ONNX Protobuf runtime refuses reads beyond a nested message boundary', () => {
  const Outer = protobuf
    .parse(
      'syntax="proto3"; message Outer { Inner inner=1; } message Inner { string text=1; }',
    )
    .root.lookupType('Outer')
  const valid = Outer.encode({ inner: { text: 'abc' } }).finish()
  assert.equal(Outer.decode(valid).inner.text, 'abc')
  assert.throws(
    () => Outer.decode([0x0a, 0x02, 0x0a, 0x03, 0x61, 0x62, 0x63]),
    RangeError,
  )
})

test('the ONNX Protobuf runtime bounds recursive Any conversion', () => {
  const Any = protobuf.Root.fromJSON(
    protobuf.common['google/protobuf/any.proto'],
  ).lookupType('google.protobuf.Any')
  let reads = 0
  const recursive = {
    get '@type'() {
      // Stop a vulnerable runtime before it exhausts the JavaScript stack.
      assert.ok(++reads <= 10, 'Any wrapper exceeded bounded probe')
      return 'type.googleapis.com/google.protobuf.Any'
    },
  }
  assert.throws(
    () => Any.fromObject(recursive, protobuf.util.recursionLimit),
    /max depth exceeded/,
  )
})

test('ONNX model schemas round-trip through their installed Protobuf runtime', () => {
  const transformersRequire = createRequire(
    require.resolve('@xenova/transformers'),
  )
  const onnxRuntimeRequire = createRequire(
    transformersRequire.resolve('onnxruntime-web'),
  )
  const { onnx } = onnxRuntimeRequire('onnx-proto')
  const Long = onnxRuntimeRequire('long')
  const model = {
    irVersion: 8,
    producerName: 'Garden',
    graph: {
      name: 'identity',
      initializer: [{ name: 'weights', dataType: 1, dims: [2, 2 ** 33] }],
    },
  }
  const decoded = onnx.ModelProto.decode(onnx.ModelProto.encode(model).finish())
  // ONNX Runtime Web converts int64 fields with its own `long` release.
  const toNumber = (value) => (Long.isLong(value) ? value.toNumber() : value)
  assert.equal(decoded.producerName, 'Garden')
  assert.equal(decoded.graph.name, 'identity')
  assert.equal(toNumber(decoded.irVersion), 8)
  assert.deepEqual(decoded.graph.initializer[0].dims.map(toNumber), [
    2,
    2 ** 33,
  ])
})

test('GraphQL Yoga reads directive variables through its installed executor', async () => {
  const graphqlPluginRequire = createRequire(
    import.meta.resolve('@executor-js/plugin-graphql'),
  )
  const { createSchema, createYoga } = graphqlPluginRequire('graphql-yoga')
  const yoga = createYoga({
    logging: false,
    schema: createSchema({
      typeDefs: 'type Query { name: String, count: Int }',
      resolvers: { Query: { name: () => 'Garden', count: () => 2 } },
    }),
  })
  const response = await yoga.fetch('http://localhost/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      query:
        'query ($withName: Boolean!, $withoutCount: Boolean!) { name @include(if: $withName) count @skip(if: $withoutCount) }',
      variables: { withName: true, withoutCount: true },
    }),
  })
  assert.deepEqual(await response.json(), { data: { name: 'Garden' } })
})

test('Seroval retains ordinary structured values and settled promises', async () => {
  const value = {
    date: new Date('2026-11-21T00:00:00Z'),
    map: new Map([['key', 7]]),
    set: new Set(['value']),
  }
  assert.deepEqual(fromJSON(toJSON(value)), value)
  const promise = fromJSON(
    await toJSONAsync(Promise.resolve({ value: 'ready' })),
  )
  assert.deepEqual(await promise, { value: 'ready' })
})

test('Seroval refuses plugin-produced then-callables without invoking them', async () => {
  class Marker {}
  let calls = 0
  const plugin = createPlugin({
    tag: 'garden/security-test/callable',
    test: (value) => value instanceof Marker,
    parse: { async: async () => ({}), sync: () => ({}) },
    serialize: () => {
      throw new Error('Source serialization is outside this test')
    },
    deserialize: () => () => {
      calls++
    },
  })
  // The fixture deliberately becomes a then-callable only after deserialization.
  // oxlint-disable-next-line unicorn/no-thenable
  const payload = await toJSONAsync(Promise.resolve({ then: new Marker() }), {
    plugins: [plugin],
  })
  assert.throws(() => fromJSON(payload, { plugins: [plugin] }))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls, 0)
})

test('IPv6 trust ranges cannot grant all IPv4 clients proxy trust', () => {
  for (const subnet of ['::ffff:10.0.0.0/8', '::/1']) {
    const trust = proxyaddr.compile(subnet)
    assert.equal(trust('203.0.113.10', 0), false)
    const request = {
      socket: { remoteAddress: '203.0.113.10' },
      headers: { 'x-forwarded-for': '127.0.0.1' },
    }
    assert.equal(proxyaddr(request, trust), '203.0.113.10')
  }
  const trust = proxyaddr.compile('::ffff:10.0.0.0/104')
  assert.equal(trust('10.1.2.3', 0), true)
  assert.equal(trust('203.0.113.10', 0), false)
})

test('Shell quoting rejects a line terminator after a comment without running a shell', () => {
  for (const newline of ['\n', '\r', '\u2028', '\u2029']) {
    assert.throws(
      () =>
        quote(['echo', 'ok', { comment: 'x' }, `a${newline}untrusted-text;#`]),
      TypeError,
    )
  }
  assert.equal(quote(['echo', 'two words']), "echo 'two words'")
})

test('Hono refuses a Lambda Host header that rewrites the request path', async () => {
  const mcpRequire = createRequire(
    import.meta.resolve('@modelcontextprotocol/sdk/server/mcp.js'),
  )
  const { Hono } = mcpRequire('hono')
  const { handle } = mcpRequire('hono/aws-lambda')
  const app = new Hono()
  app.get('/public', (context) => context.text('public'))
  app.get('/admin', (context) => context.text('admin'))
  const request = (host) =>
    handle(app)({
      httpMethod: 'GET',
      path: '/public',
      headers: { host },
      body: null,
      isBase64Encoded: false,
      requestContext: { elb: { targetGroupArn: 'arn:test' } },
    })
  const valid = await request('garden.example')
  assert.equal(valid.statusCode, 200)
  assert.equal(valid.body, 'public')
  assert.equal((await request('x/admin#')).statusCode, 400)
})

test('es-toolkit templates refuse code in compile options', () => {
  const { template } = createRequire(import.meta.resolve('mermaid'))(
    'es-toolkit/compat',
  )
  assert.equal(
    template('Hello <%= name %>')({ name: 'Garden' }),
    'Hello Garden',
  )
  const probe = 'gardenTemplateProbe'
  const assignment = `globalThis.${probe} = true`
  const injected = `a = (${assignment})`
  assert.throws(() => template('ok', { variable: injected }), /`variable`/)
  assert.throws(
    () => template('ok', { imports: { [injected]: 1 } }),
    /`imports`/,
  )
  // U+2028 ends a JavaScript line comment, so it can end the sourceURL line.
  template('ok', { sourceURL: `x\u2028${assignment}` })
  assert.equal(globalThis[probe], undefined)
})

test('Resend sends explicit HTML and text without the optional React renderer', async (t) => {
  const webRequire = createRequire(
    new URL('../apps/web/package.json', import.meta.url),
  )
  const { Resend } = webRequire('resend')
  assert.throws(
    () =>
      createRequire(webRequire.resolve('resend')).resolve(
        '@react-email/render',
      ),
    { code: 'MODULE_NOT_FOUND' },
  )
  const fetchMock = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ id: 'email_1' }),
  )
  const message = {
    from: 'garden@example.com',
    to: 'person@example.com',
    subject: 'Subject',
    html: '<p>Hello</p>',
    text: 'Hello',
  }
  const response = await new Resend('re_test').emails.send(message)
  assert.deepEqual(response.data, { id: 'email_1' })
  assert.equal(fetchMock.mock.callCount(), 1)
  const body = JSON.parse(fetchMock.mock.calls[0].arguments[1].body)
  assert.equal(body.html, message.html)
  assert.equal(body.text, message.text)
})

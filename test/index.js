'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { beforeEach, describe, it } = require('node:test')

const { makePlugin: makeHarakaPlugin } = require('haraka-test-fixtures')
const constants = require('haraka-constants')

// ---- mock the two broker client libraries -------------------------------
// The plugin require()s 'amqp' (legacy) or 'amqplib/callback_api' depending
// on config. Seed require.cache with controllable doubles so the callback
// chains run synchronously and we can force every error branch.

const amqpMock = {
  publishError: null,
  connections: [],
  reset() {
    this.publishError = null
    this.connections = []
  },
  createConnection(opts) {
    const conn = new EventEmitter()
    conn.opts = opts
    conn.exchange = (name, eopts, cb) => {
      conn.exchangeArgs = [name, eopts]
      cb({
        name,
        publish: (routing, buf, popts, pcb) => {
          conn.published = { routing, buf, popts }
          pcb(amqpMock.publishError)
        },
      })
    }
    conn.queue = (name, qopts, cb) => {
      conn.queueArgs = [name, qopts]
      cb({
        name,
        bind(exchange, routing) {
          conn.bound = { exchange, routing }
        },
      })
    }
    amqpMock.connections.push(conn)
    return conn
  },
}

const amqplibMock = {
  reset() {
    Object.assign(this, {
      url: null,
      connectErr: null,
      channelErr: null,
      exchangeErr: null,
      queueErr: null,
      sendResult: true,
      closed: false,
      lastSend: null,
      channel: null,
    })
  },
  connect(url, cb) {
    amqplibMock.url = url
    if (amqplibMock.connectErr) return cb(amqplibMock.connectErr)
    const conn = {
      close: () => {
        amqplibMock.closed = true
      },
      createConfirmChannel: (cb2) => {
        if (amqplibMock.channelErr) return cb2(amqplibMock.channelErr)
        const ch = {
          assertExchange: (n, t, o, cb3) =>
            cb3(amqplibMock.exchangeErr || null),
          assertQueue: (n, o, cb4) =>
            amqplibMock.queueErr
              ? cb4(amqplibMock.queueErr)
              : cb4(null, { queue: n }),
          sendToQueue: (q, b, o) => {
            amqplibMock.lastSend = { q, b, o }
            return amqplibMock.sendResult
          },
        }
        amqplibMock.channel = ch
        cb2(null, ch)
      },
    }
    cb(null, conn)
  },
}

const seed = (name, exports) => {
  const resolved = require.resolve(name, {
    paths: [path.resolve(__dirname, '..')],
  })
  require.cache[resolved] = {
    id: resolved,
    filename: resolved,
    loaded: true,
    exports,
  }
}
seed('amqp', amqpMock)
seed('amqplib/callback_api', amqplibMock)

// the live plugin module, for inspecting state it keeps on `exports`
// (fixtures copies exports at compile time, so plugin.exchangeMapping is a
// stale snapshot — read it from the live module instead)
const rmq = require(path.resolve(__dirname, '..'))

// ---- helpers ------------------------------------------------------------

// a connection whose transaction yields `body` to the queue hook
const txnConnection = (body = 'an email') => ({
  transaction: { message_stream: { get_data: (cb) => cb(body) } },
})

// build a plugin pinned to a given main.module ('amqp' | 'amqplib')
const makePlugin = (module = 'amqp') => {
  const plugin = makeHarakaPlugin('rabbitmq', { register: false })
  const orig = plugin.load_rabbitmq_ini
  plugin.load_rabbitmq_ini = function () {
    orig.call(this)
    this.cfg.main.module = module
  }
  return plugin
}

beforeEach(() => {
  amqpMock.reset()
  amqplibMock.reset()
  this.plugin = makeHarakaPlugin('rabbitmq', { register: false })
})

describe('load_rabbitmq_ini', () => {
  it('loads config/rabbitmq.ini', () => {
    this.plugin.load_rabbitmq_ini()
    assert.ok(this.plugin.cfg.rabbitmq)
    assert.equal(this.plugin.cfg.main.module, 'amqp')
  })

  it('coerces the documented booleans', () => {
    this.plugin.load_rabbitmq_ini()
    assert.equal(this.plugin.cfg.rabbitmq.confirm, true)
    assert.equal(this.plugin.cfg.rabbitmq.durable, true)
    assert.equal(this.plugin.cfg.rabbitmq.autoDelete, false)
  })
})

describe('register (amqp module)', () => {
  it('connects, registers the queue hook, resets exchangeMapping', () => {
    const plugin = makePlugin('amqp')
    plugin.register()
    assert.deepEqual(rmq.exchangeMapping, {})
    assert.ok(plugin.hooks.queue.includes('amqp_queue'))
    assert.equal(amqpMock.connections.length, 1)
  })

  it('passes configured credentials to createConnection', () => {
    const plugin = makePlugin('amqp')
    plugin.register()
    const { opts } = amqpMock.connections[0]
    assert.equal(opts.login, 'guest')
    assert.equal(opts.password, 'guest')
    assert.equal(opts.port, 5672)
  })

  it('the ready event wires exchange -> queue -> binding', () => {
    const plugin = makePlugin('amqp')
    plugin.register()
    const conn = amqpMock.connections[0]
    conn.emit('ready')
    assert.equal(conn.exchangeArgs[0], 'emailMessages')
    assert.equal(conn.queueArgs[0], 'email')
    assert.equal(conn.bound.routing, 'emailRouting')
    assert.equal(rmq.exchangeMapping['emailMessagesemail'].length, 1)
  })

  it('error/close listeners do not throw', () => {
    const plugin = makePlugin('amqp')
    plugin.register()
    const conn = amqpMock.connections[0]
    assert.doesNotThrow(() => {
      conn.emit('error', new Error('boom'))
      conn.emit('close', 'bye')
    })
  })
})

describe('amqp_queue', () => {
  it('calls next() with no transaction', () => {
    let args = 'unset'
    this.plugin.amqp_queue((...a) => (args = a), {})
    assert.deepEqual(args, [])
  })

  it('publishes and replies OK on success', () => {
    const plugin = makePlugin('amqp')
    plugin.register()
    amqpMock.connections[0].emit('ready')
    let action
    plugin.amqp_queue((a) => (action = a), txnConnection('msg-body'))
    assert.equal(action, constants.OK)
    assert.equal(amqpMock.connections[0].published.buf, 'msg-body')
  })

  it('re-inits and calls bare next() on publish error', () => {
    const plugin = makePlugin('amqp')
    plugin.register()
    amqpMock.connections[0].emit('ready')
    amqpMock.publishError = new Error('nack')
    let action = 'unset'
    plugin.amqp_queue((a) => (action = a), txnConnection())
    assert.equal(action, undefined)
    assert.equal(amqpMock.connections.length, 2) // re-connected
  })
})

describe('register (amqplib module)', () => {
  it('builds the URL and registers rabbitmq_queue on success', () => {
    const plugin = makePlugin('amqplib')
    plugin.register()
    assert.equal(amqplibMock.url, 'amqp://guest:guest@localhost:5672')
    assert.ok(plugin.hooks.queue.includes('rabbitmq_queue'))
  })

  it('url-encodes credentials', () => {
    const plugin = makePlugin('amqplib')
    const orig = plugin.config.get.bind(plugin.config)
    plugin.config.get = (name, opts, cb) => {
      const cfg = orig(name, opts, cb)
      if (name === 'rabbitmq.ini')
        cfg.amqplib = { ...cfg.amqplib, user: 'a@b', password: 'p/w' }
      return cfg
    }
    plugin.register()
    assert.equal(amqplibMock.url, 'amqp://a%40b:p%2Fw@localhost:5672')
  })

  it('closes the connection if assertExchange fails', () => {
    const plugin = makePlugin('amqplib')
    amqplibMock.exchangeErr = new Error('no exchange')
    plugin.register()
    assert.equal(amqplibMock.closed, true)
    assert.ok(!plugin.hooks.queue)
  })

  it('closes the connection if assertQueue fails', () => {
    const plugin = makePlugin('amqplib')
    amqplibMock.queueErr = new Error('no queue')
    plugin.register()
    assert.equal(amqplibMock.closed, true)
  })

  it('returns early on connect error without throwing', () => {
    const plugin = makePlugin('amqplib')
    amqplibMock.connectErr = new Error('refused')
    assert.doesNotThrow(() => plugin.register())
    assert.equal(amqplibMock.closed, false)
  })
})

describe('rabbitmq_queue', () => {
  it('calls next() with no transaction', () => {
    let args = 'unset'
    this.plugin.rabbitmq_queue((...a) => (args = a), {})
    assert.deepEqual(args, [])
  })

  it('replies OK when sendToQueue accepts the message', () => {
    const plugin = makePlugin('amqplib')
    plugin.register()
    let action
    plugin.rabbitmq_queue((a) => (action = a), txnConnection('body'))
    assert.equal(action, constants.OK)
    assert.equal(amqplibMock.lastSend.b, 'body')
  })

  it('calls bare next() when sendToQueue rejects', () => {
    const plugin = makePlugin('amqplib')
    plugin.register()
    amqplibMock.sendResult = false
    let action = 'unset'
    plugin.rabbitmq_queue((a) => (action = a), txnConnection())
    assert.equal(action, undefined)
  })
})

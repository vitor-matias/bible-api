import assert from "node:assert/strict"
import { once } from "node:events"
import * as net from "node:net"
import { test } from "node:test"
import { makeClientGetter } from "./redisClient"

test("requests arriving during the first handshake all wait for it", async (t) => {
  // Answers +OK to every command, which is all connecting needs.
  const sockets: net.Socket[] = []
  const server = net.createServer((socket) => {
    sockets.push(socket)
    socket.on("data", (data) => {
      const commands = data.toString().match(/^\*\d+/gm)?.length ?? 0
      socket.write("+OK\r\n".repeat(commands))
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const { port } = server.address() as net.AddressInfo
  const getClient = makeClientGetter(() => ({
    url: `redis://127.0.0.1:${port}`,
  }))
  t.after(async () => {
    ;(await getClient()).destroy()
    for (const socket of sockets) socket.destroy()
    server.close()
  })

  const ready = await Promise.all(
    [getClient(), getClient()].map(async (c) => (await c).isReady),
  )

  assert.deepEqual(ready, [true, true])
})

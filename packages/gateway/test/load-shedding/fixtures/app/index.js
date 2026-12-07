import { createServer } from 'node:http'

let interval = null

// Keeps the event loop busy for most of the time without blocking it for long
function setBusy (busy) {
  clearInterval(interval)
  interval = null

  if (busy) {
    interval = setInterval(() => {
      const end = performance.now() + 45
      while (performance.now() < end) {
        // Spin
      }
    }, 50)
  }
}

const server = createServer((req, res) => {
  if (req.url.endsWith('/busy/on')) {
    setBusy(true)
  } else if (req.url.endsWith('/busy/off')) {
    setBusy(false)
  }

  res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
  res.end(JSON.stringify({ ok: true }))
})

server.on('close', () => setBusy(false))
server.listen(0)

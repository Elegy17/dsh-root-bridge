import { submit, waitFor, labels } from './queue.js'

const abort = new AbortController()
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => abort.abort())
try {
  const chunks = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > 8192) throw Error('命令超过 8192 字节')
    chunks.push(chunk)
  }
  if (abort.signal.aborted) throw Error('已中止')
  const id = submit(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)), 600000)
  console.error(`请在 Root 桥 → 任务 核对并确认 ${id}`)
  const r = await waitFor(id, 785000, abort.signal, true, 65536)
  process.stdout.write(r.output)
  if (r.state !== 'done') console.error(labels[r.state] || r.state)
  process.exitCode = r.code ?? (r.state === 'timeout' ? 124 : 125)
} catch (err) {
  console.error(err.message)
  process.exitCode = 125
}

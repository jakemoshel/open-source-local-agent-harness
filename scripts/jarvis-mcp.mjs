#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { createConnection } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const home = process.env.JARVIS_HOME ?? join(homedir(), '.jarvis')
const localSocket = join(home, 'control.sock')
const socketPath = Buffer.byteLength(localSocket) < 100
  ? localSocket
  : join(tmpdir(), `jarvis-${createHash('sha1').update(home).digest('hex').slice(0, 10)}.sock`)
const unknownOutcome = 'No reply from Jarvis. Check Runs on this Mac before resubmitting.'

function askJarvis(prompt, signal) {
  return new Promise((resolve, reject) => {
    let response = ''
    let sent = false
    const socket = createConnection({ path: socketPath, signal }, () => {
      sent = true
      socket.write(JSON.stringify({ id: 1, op: '__delegate', args: { prompt } }) + '\n')
    })
    const timer = setTimeout(() => {
      reject(new Error(unknownOutcome))
      socket.destroy()
    }, 10 * 60_000)
    socket.setEncoding('utf8')
    socket.once('error', () => reject(new Error(sent
      ? unknownOutcome
      : 'Could not connect to Jarvis. Check that Jarvis is running.')))
    socket.once('close', () => {
      clearTimeout(timer)
      reject(new Error(unknownOutcome))
    })
    socket.on('data', (chunk) => {
      response += chunk
      const end = response.indexOf('\n')
      if ((end === -1 ? response.length : end) > 1_048_576) {
        reject(new Error(unknownOutcome))
        socket.destroy()
        return
      }
      if (end === -1) return
      try {
        const message = JSON.parse(response.slice(0, end))
        if (message?.id !== 1) throw new Error(unknownOutcome)
        if (message.error === 'Unknown request') throw new Error('The running Jarvis app needs a build with MCP delegation support.')
        if (message.error) throw new Error(message.error)
        resolve(message.result)
      } catch (error) {
        reject(error)
      } finally {
        socket.destroy()
      }
    })
  })
}

const server = new McpServer({ name: 'jarvis', version: '0.1.0' })
server.registerTool('ask_jarvis', {
  title: 'Ask Jarvis',
  description: 'Delegate a task using the accounts and tools already connected to Jarvis. The owner reviews each request on this Mac. Wait for the result and check Jarvis Runs if the connection closes before a reply.',
  inputSchema: { prompt: z.string().trim().min(1).max(1200) }
}, async ({ prompt }, { signal }) => {
  try {
    const result = await askJarvis(prompt, signal)
    if (result.status !== 'succeeded') {
      return {
        isError: true,
        content: [{ type: 'text', text: `Jarvis run ${result.runId} finished with status ${result.status}. Check Runs before resubmitting.` }],
        structuredContent: result
      }
    }
    return {
      content: [{ type: 'text', text: result.reply || 'Jarvis completed the run without a text reply.' }],
      structuredContent: result
    }
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: error.message }] }
  }
})

await server.connect(new StdioServerTransport())

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ProjectStore } from '../src/store.js'
import { parseAppendChatArgs } from '../src/ipc.js'

// ────────────────────────────────────────────────────────────
// Test helpers
// ────────────────────────────────────────────────────────────

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'project-store-test-'))
}

// ────────────────────────────────────────────────────────────
// 1. Default project creation
// ────────────────────────────────────────────────────────────

describe('ensureDefaultProject', () => {
  let tmpDir: string
  let store: ProjectStore

  beforeEach(() => {
    tmpDir = makeTempDir()
    store = new ProjectStore(tmpDir)
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('creates the default project on first call', () => {
    const proj = store.ensureDefaultProject()
    expect(proj.id).toBe('default')
    expect(proj.name).toBe('Default Project')
    expect(typeof proj.createdAt).toBe('string')
  })

  it('is idempotent: repeated calls return the same project without errors', () => {
    const first = store.ensureDefaultProject()
    const second = store.ensureDefaultProject()
    expect(second.id).toBe(first.id)
    expect(second.createdAt).toBe(first.createdAt)
  })

  it('default project is discoverable via index.json', () => {
    store.ensureDefaultProject()
    const projects = store.listProjects()
    expect(projects.find((p) => p.id === 'default')).toBeTruthy()
  })
})

// ────────────────────────────────────────────────────────────
// 2. resolveProjectForFile
// ────────────────────────────────────────────────────────────

describe('resolveProjectForFile', () => {
  let tmpDir: string
  let store: ProjectStore

  beforeEach(() => {
    tmpDir = makeTempDir()
    store = new ProjectStore(tmpDir)
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('unknown files are assigned to default', () => {
    const projectId = store.resolveProjectForFile('/fake/path/doc.docx')
    expect(projectId).toBe('default')
  })

  it('querying the same path twice returns the same projectId (cached in fileMap)', () => {
    const p1 = store.resolveProjectForFile('/fake/path/doc.docx')
    const p2 = store.resolveProjectForFile('/fake/path/doc.docx')
    expect(p1).toBe(p2)
  })

  it('records the file in the default project files list', () => {
    store.resolveProjectForFile('/fake/test.xlsx')
    const proj = store.getProject('default')
    expect(proj?.files).toContain('/fake/test.xlsx')
  })

  it('hides unsaved Sheets temp workbooks from project files', () => {
    const dir = join(tmpdir(), 'araoffice-sheets')
    const filePath = join(dir, `project-store-test-${Date.now()}.xlsx`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(filePath, 'temp')
    try {
      store.resolveProjectForFile(filePath)
      expect(store.listProjectFiles('default')).not.toContain(filePath)
    } finally {
      unlinkSync(filePath)
    }
  })
})

// ────────────────────────────────────────────────────────────
// 3. appendChatMessage + loadChat
// ────────────────────────────────────────────────────────────

describe('appendChatMessage + loadChat', () => {
  let tmpDir: string
  let store: ProjectStore

  beforeEach(() => {
    tmpDir = makeTempDir()
    store = new ProjectStore(tmpDir)
    store.ensureDefaultProject()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('appended messages can be read back', () => {
    store.appendChatMessage('default', 'chat1', { role: 'user', text: 'hello' })
    const msgs = store.loadChat('default', 'chat1')
    expect(msgs).toHaveLength(1)
    expect(msgs[0].role).toBe('user')
    expect(msgs[0].text).toBe('hello')
  })

  it('seq increases monotonically', () => {
    store.appendChatMessage('default', 'chat1', { role: 'user', text: 'a' })
    store.appendChatMessage('default', 'chat1', { role: 'assistant', text: 'b' })
    store.appendChatMessage('default', 'chat1', { role: 'user', text: 'c' })
    const msgs = store.loadChat('default', 'chat1')
    expect(msgs[0].seq).toBe(0)
    expect(msgs[1].seq).toBe(1)
    expect(msgs[2].seq).toBe(2)
  })

  it('seq survives a store restart with more messages than the read limit', () => {
    const chatsDir = join(tmpDir, 'projects', 'default', 'chats')
    mkdirSync(chatsDir, { recursive: true })
    writeFileSync(
      join(chatsDir, 'chatLimit.jsonl'),
      `${Array.from({ length: 250 }, (_, seq) =>
        JSON.stringify({ seq, ts: '', role: 'user', text: `m${seq}` }),
      ).join('\n')}\n`,
      'utf8',
    )
    const store2 = new ProjectStore(tmpDir)
    store2.appendChatMessage('default', 'chatLimit', { role: 'user', text: 'm250' })
    const msgs = store2.loadChat('default', 'chatLimit', Infinity)
    expect(msgs.at(-1)!.seq).toBe(250)
  })

  it('ts is a valid UTC ISO string', () => {
    store.appendChatMessage('default', 'chat1', { role: 'user', text: 'hi' })
    const msgs = store.loadChat('default', 'chat1')
    expect(() => new Date(msgs[0].ts).toISOString()).not.toThrow()
  })

  it('tools field is persisted correctly', () => {
    store.appendChatMessage('default', 'chat1', {
      role: 'assistant',
      text: 'done',
      tools: [{ name: 'write_file', summary: 'wrote 3 lines', isError: false }],
    })
    const msgs = store.loadChat('default', 'chat1')
    expect(msgs[0].tools?.[0].name).toBe('write_file')
  })

  it('records tool source links, bounded and sanitized, so a reload keeps its sources', () => {
    store.appendChatMessage('default', 'chat1', {
      role: 'assistant',
      text: 'searched',
      tools: [
        {
          name: 'web_search',
          summary: 'Web search',
          links: [
            { url: 'https://example.com/a', title: 'A' },
            { url: 'javascript:alert(1)' },
            // an unbounded title/url must be clipped, not written verbatim
            { url: `https://example.com/${'x'.repeat(4000)}`, title: 't'.repeat(500) },
            ...Array.from({ length: 12 }, (_, i) => ({ url: `https://example.com/${i}` })),
          ],
        },
      ],
    })
    const links = store.loadChat('default', 'chat1')[0]?.tools?.[0]?.links ?? []
    expect(links.length).toBe(10)
    expect(links[0]).toEqual({ url: 'https://example.com/a', title: 'A' })
    // the allowlist decision stays at render time; the store only bounds size
    expect(links[1]).toEqual({ url: 'javascript:alert(1)' })
    expect(links[2]?.url.length).toBe(2048)
    expect(links[2]?.title?.length).toBe(200)
  })

  it('never writes a links field when none were recorded (legacy shape)', () => {
    store.appendChatMessage('default', 'chat1', {
      role: 'assistant',
      text: 'read',
      tools: [{ name: 'read_pages', summary: 'Read pages 1-2' }],
    })
    expect(store.loadChat('default', 'chat1')[0]?.tools?.[0]).not.toHaveProperty('links')
  })

  it('limit parameter: returns the most recent valid messages across UTF-8 chunk boundaries', () => {
    const chatsDir = join(tmpDir, 'projects', 'default', 'chats')
    mkdirSync(chatsDir, { recursive: true })
    const longText = '🧪'.repeat(4_096)
    writeFileSync(
      join(chatsDir, 'chatLimit.jsonl'),
      [
        JSON.stringify({ seq: 0, ts: '', role: 'user', text: 'older' }),
        JSON.stringify({ seq: 1, ts: '', role: 'assistant', text: longText }),
        '{invalid json',
        JSON.stringify({ seq: 2, ts: '', role: 'user', text: 'newest' }),
      ].join('\n'),
      'utf8',
    )
    const msgs = store.loadChat('default', 'chatLimit', 2)
    expect(msgs.map((message) => message.seq)).toEqual([1, 2])
    expect(msgs[0].text).toBe(longText)
    expect(msgs[1].text).toBe('newest')
  })

  it('loads full histories larger than the argument-count limit', () => {
    const chatsDir = join(tmpDir, 'projects', 'default', 'chats')
    mkdirSync(chatsDir, { recursive: true })
    const messageCount = 150_000
    writeFileSync(
      join(chatsDir, 'largeHistory.jsonl'),
      `${Array.from({ length: messageCount }, (_, seq) =>
        JSON.stringify({ seq, ts: '', role: 'user', text: '' }),
      ).join('\n')}\n`,
      'utf8',
    )

    const messages = store.loadChat('default', 'largeHistory', Infinity)
    expect(messages).toHaveLength(messageCount)
    expect(messages[0].seq).toBe(0)
    expect(messages.at(-1)!.seq).toBe(messageCount - 1)
    const finite = store.loadChat('default', 'largeHistory', messageCount)
    expect(finite).toHaveLength(messageCount)
    expect(finite[0].seq).toBe(0)
    expect(finite.at(-1)!.seq).toBe(messageCount - 1)
  })

  it('nonexistent chat returns an empty array', () => {
    const msgs = store.loadChat('default', 'nonexistent')
    expect(msgs).toEqual([])
  })

  it('empty text can be written and read back', () => {
    store.appendChatMessage('default', 'chat1', { role: 'assistant', text: '' })
    const msgs = store.loadChat('default', 'chat1')
    expect(msgs[0].text).toBe('')
  })
})

// ────────────────────────────────────────────────────────────
// 4. Tolerance for corrupted JSONL lines
// ────────────────────────────────────────────────────────────

describe('JSONL corrupted-line tolerance', () => {
  let tmpDir: string
  let store: ProjectStore

  beforeEach(() => {
    tmpDir = makeTempDir()
    store = new ProjectStore(tmpDir)
    store.ensureDefaultProject()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('skips bad lines and reads the rest normally', () => {
    // Write normal messages first
    store.appendChatMessage('default', 'chatCorrupt', { role: 'user', text: 'good1' })
    store.appendChatMessage('default', 'chatCorrupt', { role: 'assistant', text: 'good2' })

    // Manually insert a corrupted line into the JSONL
    const chatPath = join(tmpDir, 'projects', 'default', 'chats', 'chatCorrupt.jsonl')
    writeFileSync(chatPath, readFileSyncHelper(chatPath) + '{ invalid json line \n', 'utf8')

    // Append another normal message (new store instance; the seq counter rebuilds from the file)
    const store2 = new ProjectStore(tmpDir)
    store2.appendChatMessage('default', 'chatCorrupt', { role: 'user', text: 'good3' })

    const msgs = store2.loadChat('default', 'chatCorrupt')
    expect(msgs.length).toBe(3) // the bad line was skipped
    expect(msgs.map((m) => m.text)).toEqual(['good1', 'good2', 'good3'])
  })

  it('all bad lines: returns an empty array without crashing', () => {
    const chatPath = join(tmpDir, 'projects', 'default', 'chats', 'badChat.jsonl')
    const dir = join(tmpDir, 'projects', 'default', 'chats')
    mkdirSyncHelper(dir)
    writeFileSync(chatPath, 'not json\nalso bad\n{incomplete\n', 'utf8')

    const msgs = store.loadChat('default', 'badChat')
    expect(msgs).toEqual([])
  })
})

// ────────────────────────────────────────────────────────────
// 5. rebindChat
// ────────────────────────────────────────────────────────────

describe('rebindChat', () => {
  let tmpDir: string
  let store: ProjectStore

  beforeEach(() => {
    tmpDir = makeTempDir()
    store = new ProjectStore(tmpDir)
    store.ensureDefaultProject()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('after rebind the old chatId has no history and the new chatId does', () => {
    store.appendChatMessage('default', 'unsaved-1234', { role: 'user', text: 'hello' })
    store.appendChatMessage('default', 'unsaved-1234', { role: 'assistant', text: 'world' })

    const newChatId = ProjectStore.chatIdForFile('/home/user/doc.docx')
    store.rebindChat('default', 'unsaved-1234', newChatId)

    const oldMsgs = store.loadChat('default', 'unsaved-1234')
    expect(oldMsgs).toHaveLength(0)

    const newMsgs = store.loadChat('default', newChatId)
    expect(newMsgs).toHaveLength(2)
  })

  it('appending after rebind continues seq from the correct position', () => {
    store.appendChatMessage('default', 'unsaved-5678', { role: 'user', text: 'msg0' })
    store.appendChatMessage('default', 'unsaved-5678', { role: 'assistant', text: 'msg1' })

    const newId = 'aabbccdd11223344'
    store.rebindChat('default', 'unsaved-5678', newId)
    store.appendChatMessage('default', newId, { role: 'user', text: 'msg2' })

    const msgs = store.loadChat('default', newId)
    expect(msgs).toHaveLength(3)
    expect(msgs[2].seq).toBe(2) // seq starts at 0 and continues after rebind
  })

  it('keeps the source boundary across a plain rebind (no merge)', () => {
    store.appendChatMessage('default', 'unsaved-cut', { role: 'user', text: 'old-0' })
    store.appendChatMessage('default', 'unsaved-cut', { role: 'assistant', text: 'old-1' })
    store.startNewChat('default', 'unsaved-cut')
    store.appendChatMessage('default', 'unsaved-cut', { role: 'user', text: 'new-2' })

    store.rebindChat('default', 'unsaved-cut', 'plain-cut-target')

    expect(store.chatBoundary('plain-cut-target')).toBe(2)
    const restarted = new ProjectStore(tmpDir)
    expect(restarted.chatBoundary('plain-cut-target')).toBe(2)
    expect(
      restarted
        .loadChat('default', 'plain-cut-target')
        .filter((m) => m.seq >= restarted.chatBoundary('plain-cut-target'))
        .map((m) => m.text),
    ).toEqual(['new-2'])
  })

  it('tempId === newChatId: no-op without errors', () => {
    store.appendChatMessage('default', 'sameId', { role: 'user', text: 'hi' })
    expect(() => store.rebindChat('default', 'sameId', 'sameId')).not.toThrow()
    expect(store.loadChat('default', 'sameId')).toHaveLength(1)
  })

  it('does not throw when the source file does not exist', () => {
    expect(() => store.rebindChat('default', 'ghost-id', 'new-id')).not.toThrow()
  })

  it('merges when the target file exists: old history kept, temp messages re-sequenced at the end', () => {
    const newId = ProjectStore.chatIdForFile('/home/user/existing.docx')
    store.appendChatMessage('default', newId, { role: 'user', text: 'old-0' })
    store.appendChatMessage('default', newId, { role: 'assistant', text: 'old-1' })
    store.appendChatMessage('default', 'unsaved-merge', { role: 'user', text: 'new-0' })

    store.rebindChat('default', 'unsaved-merge', newId)

    const msgs = store.loadChat('default', newId)
    expect(msgs.map((m) => m.text)).toEqual(['old-0', 'old-1', 'new-0'])
    expect(msgs.map((m) => m.seq)).toEqual([0, 1, 2])
    expect(store.loadChat('default', 'unsaved-merge')).toHaveLength(0)

    store.appendChatMessage('default', newId, { role: 'assistant', text: 'after' })
    expect(store.loadChat('default', newId).map((m) => m.seq)).toEqual([0, 1, 2, 3])
  })

  it('preserves the source New-chat boundary when merging (older merged messages stay earlier)', () => {
    const newId = ProjectStore.chatIdForFile('/home/user/merge-boundary.docx')
    // Target: its own earlier conversation + active turn
    store.appendChatMessage('default', newId, { role: 'user', text: 'target-old-0' })
    store.appendChatMessage('default', newId, { role: 'assistant', text: 'target-active-1' })
    store.startNewChat('default', newId)
    // Source: earlier conversation + active turn (the unsaved session being saved)
    store.appendChatMessage('default', 'unsaved-boundary', { role: 'user', text: 'src-old-0' })
    store.appendChatMessage('default', 'unsaved-boundary', {
      role: 'assistant',
      text: 'src-old-1',
    })
    store.startNewChat('default', 'unsaved-boundary')
    store.appendChatMessage('default', 'unsaved-boundary', { role: 'user', text: 'src-new-2' })
    store.appendChatMessage('default', 'unsaved-boundary', {
      role: 'assistant',
      text: 'src-new-3',
    })

    store.rebindChat('default', 'unsaved-boundary', newId)

    const messages = store.loadChat('default', newId)
    // Nothing is deleted: target + source rows are all present, renumbered
    expect(messages.map((m) => m.text)).toEqual([
      'target-old-0',
      'target-active-1',
      'src-old-0',
      'src-old-1',
      'src-new-2',
      'src-new-3',
    ])
    expect(messages.map((m) => m.seq)).toEqual([0, 1, 2, 3, 4, 5])

    // The source boundary (seq 2) maps to merged seq 4: only the source's active
    // turn is active. The target's old active turn must not re-enter it.
    expect(store.chatBoundary(newId)).toBe(4)
    const active = messages.filter((m) => m.seq >= store.chatBoundary(newId))
    expect(active.map((m) => m.text)).toEqual(['src-new-2', 'src-new-3'])

    // A restart keeps the merged boundary; the next message lands in the active part
    const restarted = new ProjectStore(tmpDir)
    expect(restarted.chatBoundary(newId)).toBe(4)
    restarted.appendChatMessage('default', newId, { role: 'user', text: 'after-restart' })
    const reopened = restarted.loadChat('default', newId)
    expect(reopened.at(-1)?.seq).toBe(6)
    expect(reopened.filter((m) => m.seq >= restarted.chatBoundary(newId))).toHaveLength(3)
  })

  it('keeps a whole legacy source active and the target earlier when the source had no boundary', () => {
    const newId = ProjectStore.chatIdForFile('/home/user/merge-legacy.docx')
    store.appendChatMessage('default', newId, { role: 'user', text: 'target-0' })
    store.appendChatMessage('default', newId, { role: 'assistant', text: 'target-1' })
    // Legacy source: one continuous conversation, never cut by New chat
    store.appendChatMessage('default', 'unsaved-legacy', { role: 'user', text: 'source-0' })
    store.appendChatMessage('default', 'unsaved-legacy', { role: 'assistant', text: 'source-1' })

    store.rebindChat('default', 'unsaved-legacy', newId)

    const messages = store.loadChat('default', newId)
    expect(messages.map((m) => m.text)).toEqual(['target-0', 'target-1', 'source-0', 'source-1'])
    // The whole source stays active; the target is older, kept but not seeded
    expect(store.chatBoundary(newId)).toBe(2)
    expect(messages.filter((m) => m.seq >= store.chatBoundary(newId)).map((m) => m.text)).toEqual([
      'source-0',
      'source-1',
    ])
  })

  it('keeps the source boundary when a merge target has none', () => {
    const newId = ProjectStore.chatIdForFile('/home/user/merge-target-none.docx')
    store.appendChatMessage('default', newId, { role: 'user', text: 'target-0' })
    store.appendChatMessage('default', 'unsaved-src-cut', { role: 'user', text: 'old-0' })
    store.appendChatMessage('default', 'unsaved-src-cut', { role: 'assistant', text: 'old-1' })
    store.startNewChat('default', 'unsaved-src-cut')
    store.appendChatMessage('default', 'unsaved-src-cut', { role: 'user', text: 'new-2' })

    store.rebindChat('default', 'unsaved-src-cut', newId)

    const messages = store.loadChat('default', newId)
    expect(messages.map((m) => m.text)).toEqual(['target-0', 'old-0', 'old-1', 'new-2'])
    // The buffered target row must not collide with the renumbered source rows
    expect(messages.map((m) => m.seq)).toEqual([0, 1, 2, 3])
    expect(store.chatBoundary(newId)).toBe(3)
    expect(messages.filter((m) => m.seq >= store.chatBoundary(newId)).map((m) => m.text)).toEqual([
      'new-2',
    ])
  })

  it('keeps the source chat when persisting a merge fails', () => {
    const chatsDir = join(tmpDir, 'projects', 'default', 'chats')
    mkdirSync(chatsDir, { recursive: true })
    const sourcePath = join(chatsDir, 'unsaved-failed.jsonl')
    writeFileSync(
      sourcePath,
      `${JSON.stringify({ seq: 0, ts: '', role: 'user', text: 'keep me' })}\n`,
      'utf8',
    )
    mkdirSync(join(chatsDir, 'merge-target.jsonl'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(() => store.rebindChat('default', 'unsaved-failed', 'merge-target')).toThrow()
    } finally {
      warn.mockRestore()
    }
    expect(existsSync(sourcePath)).toBe(true)
  })

  it('merges every source message when history exceeds 10,000', () => {
    const newId = ProjectStore.chatIdForFile('/home/user/large-existing.docx')
    store.appendChatMessage('default', newId, { role: 'user', text: 'old-0' })
    store.appendChatMessage('default', newId, { role: 'assistant', text: 'old-1' })
    const sourcePath = join(tmpDir, 'projects', 'default', 'chats', 'unsaved-large.jsonl')
    writeFileSync(
      sourcePath,
      `${Array.from({ length: 10_001 }, (_, seq) =>
        JSON.stringify({
          seq,
          ts: '',
          role: seq % 2 === 0 ? 'user' : 'assistant',
          text: `source-${seq}`,
        }),
      ).join('\n')}\n`,
      'utf8',
    )

    store.rebindChat('default', 'unsaved-large', newId)

    const messages = store.loadChat('default', newId, Infinity)
    expect(messages).toHaveLength(10_003)
    expect(messages[2].text).toBe('source-0')
    expect(messages.at(-1)!.text).toBe('source-10000')
    expect(messages.map((message) => message.seq)).toEqual(
      Array.from({ length: 10_003 }, (_, seq) => seq),
    )
    expect(existsSync(sourcePath)).toBe(false)
  })
})

// ────────────────────────────────────────────────────────────
// 5b. rebindChatToFile
// ────────────────────────────────────────────────────────────

describe('rebindChatToFile', () => {
  let tmpDir: string
  let store: ProjectStore

  beforeEach(() => {
    tmpDir = makeTempDir()
    store = new ProjectStore(tmpDir)
    store.ensureDefaultProject()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('computes chatId from path, registers fileMap, returns new ids, and history is recoverable by path', () => {
    store.appendChatMessage('default', 'unsaved-9999', { role: 'user', text: 'generate a deck' })
    store.appendChatMessage('default', 'unsaved-9999', { role: 'assistant', text: 'generated' })

    const draftPath = '/Users/x/Documents/ARAOffice/AI Strategy.pptx'
    const ids = store.rebindChatToFile('default', 'unsaved-9999', draftPath)

    expect(ids.chatId).toBe(ProjectStore.chatIdForFile(draftPath))
    // Simulate reopening: resolving by path yields the same projectId/chatId with full history
    expect(store.resolveProjectForFile(draftPath)).toBe(ids.projectId)
    const msgs = store.loadChat(ids.projectId, ids.chatId)
    expect(msgs.map((m) => m.text)).toEqual(['generate a deck', 'generated'])
  })

  it('moves history into the owning project when the file already belongs to another project', () => {
    const proj = store.createProject('Research Project')
    const filePath = '/Users/x/Documents/ARAOffice/Beijing Research.pptx'
    store.moveFileToProject(filePath, proj.id)

    store.appendChatMessage('default', 'unsaved-7777', { role: 'user', text: 'hi' })
    store.appendChatMessage('default', 'unsaved-7777', { role: 'assistant', text: 'ok' })
    const ids = store.rebindChatToFile('default', 'unsaved-7777', filePath)

    expect(ids.projectId).toBe(proj.id)
    expect(store.loadChat(proj.id, ids.chatId)).toHaveLength(2)
    expect(store.loadChat('default', ids.chatId)).toHaveLength(0)
  })
})

// ────────────────────────────────────────────────────────────
// 5c. Save As copies active history without moving either file's identity
// ────────────────────────────────────────────────────────────

describe('copyChatToFile', () => {
  let tmpDir: string
  let store: ProjectStore

  beforeEach(() => {
    tmpDir = makeTempDir()
    store = new ProjectStore(tmpDir)
    store.ensureDefaultProject()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('keeps both file histories and boundaries independent after Save As', () => {
    const sourcePath = '/docs/source.pdf'
    const targetPath = '/docs/destination.pdf'
    const source = store.resolveChatForFile(sourcePath)
    const target = store.resolveChatForFile(targetPath)

    for (const text of ['source-earlier-question', 'source-earlier-answer']) {
      store.appendChatMessage(source.projectId, source.chatId, {
        role: text.endsWith('question') ? 'user' : 'assistant',
        text,
      })
    }
    store.startNewChat(source.projectId, source.chatId)
    for (const text of ['source-active-question', 'source-active-answer']) {
      store.appendChatMessage(source.projectId, source.chatId, {
        role: text.endsWith('question') ? 'user' : 'assistant',
        text,
      })
    }

    for (const text of ['target-earlier-question', 'target-earlier-answer']) {
      store.appendChatMessage(target.projectId, target.chatId, {
        role: text.endsWith('question') ? 'user' : 'assistant',
        text,
      })
    }
    store.startNewChat(target.projectId, target.chatId)
    for (const text of ['target-active-question', 'target-active-answer']) {
      store.appendChatMessage(target.projectId, target.chatId, {
        role: text.endsWith('question') ? 'user' : 'assistant',
        text,
      })
    }

    const rebound = store.copyChatToFile(
      source.projectId,
      source.chatId,
      targetPath,
      'save-as-copy-1',
    )

    expect(rebound).toMatchObject({ ...target, boundarySeq: 4 })
    expect(store.resolveChatForFile(sourcePath)).toEqual({ ...source, boundarySeq: 2 })
    expect(store.resolveChatForFile(targetPath)).toEqual({ ...target, boundarySeq: 4 })
    expect(store.loadChat(source.projectId, source.chatId).map((row) => row.text)).toEqual([
      'source-earlier-question',
      'source-earlier-answer',
      'source-active-question',
      'source-active-answer',
    ])
    expect(store.loadChat(target.projectId, target.chatId).map((row) => row.text)).toEqual([
      'target-earlier-question',
      'target-earlier-answer',
      'target-active-question',
      'target-active-answer',
      'source-active-question',
      'source-active-answer',
    ])
    expect(JSON.stringify(store.loadChat(target.projectId, target.chatId))).not.toContain('__copy')

    const restarted = new ProjectStore(tmpDir)
    const reopenedSource = restarted.resolveChatForFile(sourcePath)
    const reopenedTarget = restarted.resolveChatForFile(targetPath)
    expect(reopenedSource.chatId).toBe(source.chatId)
    expect(reopenedSource.boundarySeq).toBe(2)
    expect(reopenedTarget.chatId).toBe(target.chatId)
    expect(reopenedTarget.boundarySeq).toBe(4)
    restarted.appendChatMessage(reopenedSource.projectId, reopenedSource.chatId, {
      role: 'user',
      text: 'source-future',
    })
    restarted.appendChatMessage(reopenedTarget.projectId, reopenedTarget.chatId, {
      role: 'user',
      text: 'target-future',
    })
    expect(
      restarted.loadChat(reopenedSource.projectId, reopenedSource.chatId).at(-1),
    ).toMatchObject({
      seq: 4,
      text: 'source-future',
    })
    expect(
      restarted.loadChat(reopenedTarget.projectId, reopenedTarget.chatId).at(-1),
    ).toMatchObject({
      seq: 6,
      text: 'target-future',
    })
  })

  it('flushes a buffered source message before copying so both histories are durable', () => {
    const sourcePath = '/docs/opening-source.pdf'
    const targetPath = '/docs/opening-destination.pdf'
    const source = store.resolveChatForFile(sourcePath)
    const target = store.resolveChatForFile(targetPath)
    const sourceTranscript = join(
      tmpDir,
      'projects',
      source.projectId,
      'chats',
      `${source.chatId}.jsonl`,
    )

    expect(
      store.appendChatMessage(source.projectId, source.chatId, {
        role: 'user',
        text: 'first opening question',
      }),
    ).toBe(true)
    expect(existsSync(sourceTranscript)).toBe(false)

    store.copyChatToFile(source.projectId, source.chatId, targetPath, 'opening-copy')

    expect(existsSync(sourceTranscript)).toBe(true)
    expect(store.loadChat(source.projectId, source.chatId).map((row) => row.text)).toEqual([
      'first opening question',
    ])
    expect(store.loadChat(target.projectId, target.chatId).map((row) => row.text)).toEqual([
      'first opening question',
    ])
  })

  it('closes destination history when Save As copies an empty New-chat session', () => {
    const sourcePath = '/docs/empty-source.pdf'
    const targetPath = '/docs/empty-destination.pdf'
    const source = store.resolveChatForFile(sourcePath)
    const target = store.resolveChatForFile(targetPath)
    store.appendChatMessage(source.projectId, source.chatId, {
      role: 'user',
      text: 'closed source',
    })
    store.startNewChat(source.projectId, source.chatId)
    store.appendChatMessage(target.projectId, target.chatId, {
      role: 'user',
      text: 'target question',
    })
    store.appendChatMessage(target.projectId, target.chatId, {
      role: 'assistant',
      text: 'target answer',
    })

    const copied = store.copyChatToFile(source.projectId, source.chatId, targetPath, 'empty-copy')

    expect(copied.boundarySeq).toBe(2)
    expect(store.resolveChatForFile(sourcePath).boundarySeq).toBe(1)
    expect(store.resolveChatForFile(targetPath).boundarySeq).toBe(2)
    expect(store.loadChat(source.projectId, source.chatId).map((row) => row.text)).toEqual([
      'closed source',
    ])
    expect(store.loadChat(target.projectId, target.chatId).map((row) => row.text)).toEqual([
      'target question',
      'target answer',
    ])
  })

  it('recovers a failed boundary write on retry without duplicating copied messages', () => {
    const sourcePath = '/docs/retry-source.pdf'
    const targetPath = '/docs/retry-destination.pdf'
    const source = store.resolveChatForFile(sourcePath)
    const target = store.resolveChatForFile(targetPath)
    store.appendChatMessage(source.projectId, source.chatId, {
      role: 'user',
      text: 'source-question',
    })
    store.appendChatMessage(source.projectId, source.chatId, {
      role: 'assistant',
      text: 'source-answer',
    })
    store.appendChatMessage(target.projectId, target.chatId, {
      role: 'user',
      text: 'target-question',
    })
    store.appendChatMessage(target.projectId, target.chatId, {
      role: 'assistant',
      text: 'target-answer',
    })

    const blockedTempPath = join(tmpDir, 'projects', 'index.json.tmp')
    mkdirSync(blockedTempPath)
    expect(() =>
      store.copyChatToFile(source.projectId, source.chatId, targetPath, 'save-as-copy-retry'),
    ).toThrow()
    expect(store.loadChat(source.projectId, source.chatId).map((row) => row.text)).toEqual([
      'source-question',
      'source-answer',
    ])
    expect(store.loadChat(target.projectId, target.chatId).map((row) => row.text)).toEqual([
      'target-question',
      'target-answer',
      'source-question',
      'source-answer',
    ])

    rmSync(blockedTempPath, { recursive: true, force: true })
    const recovered = store.copyChatToFile(
      source.projectId,
      source.chatId,
      targetPath,
      'save-as-copy-retry',
    )
    expect(recovered.boundarySeq).toBe(2)
    expect(store.loadChat(target.projectId, target.chatId)).toHaveLength(4)
    expect(store.resolveChatForFile(targetPath).boundarySeq).toBe(2)
  })
})

// ────────────────────────────────────────────────────────────
// 5d. Stable chatId mapping and rename tracking
// ────────────────────────────────────────────────────────────

describe('resolveChatForFile / fileRenamed', () => {
  let tmpDir: string
  let store: ProjectStore

  beforeEach(() => {
    tmpDir = makeTempDir()
    store = new ProjectStore(tmpDir)
    store.ensureDefaultProject()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('chatId stays the same after rename and history follows the file', () => {
    const oldPath = '/Users/x/Documents/ARAOffice/old-name.pptx'
    const ids = store.resolveChatForFile(oldPath)
    store.appendChatMessage(ids.projectId, ids.chatId, { role: 'user', text: 'q' })
    store.appendChatMessage(ids.projectId, ids.chatId, { role: 'assistant', text: 'a' })

    const newPath = '/Users/x/Documents/ARAOffice/new-name.pptx'
    store.fileRenamed(oldPath, newPath)

    const after = store.resolveChatForFile(newPath)
    expect(after.chatId).toBe(ids.chatId)
    expect(store.loadChat(after.projectId, after.chatId)).toHaveLength(2)
  })

  it('legacy data without mapping (path-hash chatId) can still recover history after rename', () => {
    const oldPath = '/Users/x/Documents/ARAOffice/legacy.docx'
    const legacyChatId = ProjectStore.chatIdForFile(oldPath)
    store.resolveProjectForFile(oldPath) // registers only fileMap, not chatIdByPath (simulates old data)
    store.appendChatMessage('default', legacyChatId, { role: 'user', text: 'q' })
    store.appendChatMessage('default', legacyChatId, { role: 'assistant', text: 'a' })

    const newPath = '/Users/x/Documents/ARAOffice/legacy-renamed.docx'
    store.fileRenamed(oldPath, newPath)

    const after = store.resolveChatForFile(newPath)
    expect(after.chatId).toBe(legacyChatId)
    expect(store.loadChat(after.projectId, after.chatId)).toHaveLength(2)
  })

  it('rename after rebindChatToFile still resolves to the same history', () => {
    store.appendChatMessage('default', 'unsaved-1', { role: 'user', text: 'q' })
    store.appendChatMessage('default', 'unsaved-1', { role: 'assistant', text: 'a' })
    const draft = '/Users/x/Documents/ARAOffice/draft.pptx'
    const ids = store.rebindChatToFile('default', 'unsaved-1', draft)

    const renamed = '/Users/x/Documents/ARAOffice/final-name.pptx'
    store.fileRenamed(draft, renamed)
    const after = store.resolveChatForFile(renamed)
    expect(after.chatId).toBe(ids.chatId)
    expect(store.loadChat(after.projectId, after.chatId).map((m) => m.text)).toEqual(['q', 'a'])
  })
})

// ────────────────────────────────────────────────────────────
// 5d. Buffering before the first assistant message (empty sessions create no file)
// ────────────────────────────────────────────────────────────

describe('appendChatMessage opening buffer', () => {
  let tmpDir: string
  let store: ProjectStore

  beforeEach(() => {
    tmpDir = makeTempDir()
    store = new ProjectStore(tmpDir)
    store.ensureDefaultProject()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  const chatFile = (chatId: string) =>
    join(tmpDir, 'projects', 'default', 'chats', `${chatId}.jsonl`)

  it('no file is created with only user messages, but loadChat still reads the buffer', () => {
    store.appendChatMessage('default', 'unsaved-buf', {
      role: 'user',
      text: 'question without answer',
    })
    expect(existsSync(chatFile('unsaved-buf'))).toBe(false)
    expect(store.loadChat('default', 'unsaved-buf').map((m) => m.text)).toEqual([
      'question without answer',
    ])
  })

  it('creates the file when the first assistant message arrives, flushing the buffer with continuous seq', () => {
    store.appendChatMessage('default', 'unsaved-buf2', { role: 'user', text: 'q' })
    store.appendChatMessage('default', 'unsaved-buf2', { role: 'assistant', text: 'a' })
    expect(existsSync(chatFile('unsaved-buf2'))).toBe(true)
    const msgs = store.loadChat('default', 'unsaved-buf2')
    expect(msgs.map((m) => m.text)).toEqual(['q', 'a'])
    expect(msgs.map((m) => m.seq)).toEqual([0, 1])
  })

  it('buffer is materialized on rebind: user-only messages are kept with the file', () => {
    store.appendChatMessage('default', 'unsaved-buf3', {
      role: 'user',
      text: 'generation interrupted',
    })
    const ids = store.rebindChatToFile(
      'default',
      'unsaved-buf3',
      '/Users/x/Documents/ARAOffice/interrupted.pptx',
    )
    expect(store.loadChat(ids.projectId, ids.chatId).map((m) => m.text)).toEqual([
      'generation interrupted',
    ])
  })

  it('oversized tool input/output is truncated to 16k on disk; attachment metadata is preserved', () => {
    const big = 'x'.repeat(20_000)
    store.appendChatMessage('default', 'tools-chat', {
      role: 'user',
      text: 'q',
      attachments: [{ name: 'asset.pdf', path: '/tmp/asset.pdf', ext: 'pdf', sizeBytes: 123 }],
    })
    store.appendChatMessage('default', 'tools-chat', {
      role: 'assistant',
      text: 'a',
      tools: [{ name: 'read_slide', summary: 'read page 1', input: big, output: big }],
    })
    const msgs = store.loadChat('default', 'tools-chat')
    expect(msgs[0].attachments).toEqual([
      { name: 'asset.pdf', path: '/tmp/asset.pdf', ext: 'pdf', sizeBytes: 123 },
    ])
    expect(msgs[1].tools?.[0].input).toHaveLength(16_000)
    expect(msgs[1].tools?.[0].output).toHaveLength(16_000)
    expect(msgs[1].tools?.[0].summary).toBe('read page 1')
  })

  it('user messages appended to a chat with an existing file are written directly, not buffered', () => {
    store.appendChatMessage('default', 'has-file', { role: 'user', text: 'q1' })
    store.appendChatMessage('default', 'has-file', { role: 'assistant', text: 'a1' })
    store.appendChatMessage('default', 'has-file', { role: 'user', text: 'q2' })
    const raw = store.loadChat('default', 'has-file')
    expect(raw.map((m) => m.text)).toEqual(['q1', 'a1', 'q2'])
    expect(existsSync(chatFile('has-file'))).toBe(true)
  })
})

// ────────────────────────────────────────────────────────────
// 6. listChats
// ────────────────────────────────────────────────────────────

describe('listChats', () => {
  let tmpDir: string
  let store: ProjectStore

  beforeEach(() => {
    tmpDir = makeTempDir()
    store = new ProjectStore(tmpDir)
    store.ensureDefaultProject()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('returns the list of existing chats', () => {
    store.appendChatMessage('default', 'chat-a', { role: 'user', text: 'a' })
    store.appendChatMessage('default', 'chat-a', { role: 'assistant', text: 'ra' })
    store.appendChatMessage('default', 'chat-b', { role: 'user', text: 'b' })
    store.appendChatMessage('default', 'chat-b', { role: 'assistant', text: 'rb' })
    const list = store.listChats('default')
    const ids = list.map((c) => c.chatId).sort()
    expect(ids).toEqual(['chat-a', 'chat-b'])
  })

  it('returns an empty array when the chats directory does not exist', () => {
    expect(store.listChats('nonexistent-project')).toEqual([])
  })
})

// ────────────────────────────────────────────────────────────
// 7. chatIdForFile
// ────────────────────────────────────────────────────────────

describe('chatIdForFile', () => {
  it('same path returns the same id', () => {
    const a = ProjectStore.chatIdForFile('/home/user/test.pptx')
    const b = ProjectStore.chatIdForFile('/home/user/test.pptx')
    expect(a).toBe(b)
  })

  it('different paths return different ids', () => {
    const a = ProjectStore.chatIdForFile('/home/user/a.pptx')
    const b = ProjectStore.chatIdForFile('/home/user/b.pptx')
    expect(a).not.toBe(b)
  })

  it('returns a 16-character hex string', () => {
    const id = ProjectStore.chatIdForFile('/any/path.xlsx')
    expect(id).toHaveLength(16)
    expect(/^[0-9a-f]{16}$/.test(id)).toBe(true)
  })
})

// ────────────────────────────────────────────────────────────
// Helpers (Node built-in wrappers, avoiding import cycles)
// ────────────────────────────────────────────────────────────

import { readFileSync as _readFileSync, mkdirSync as _mkdirSync } from 'node:fs'

function readFileSyncHelper(p: string): string {
  try {
    return _readFileSync(p, 'utf8')
  } catch {
    return ''
  }
}

// ────────────────────────────────────────────────────────────
// 8. P1: createProject / renameProject / deleteProject
// ────────────────────────────────────────────────────────────

describe('createProject', () => {
  let tmpDir: string
  let store: ProjectStore

  beforeEach(() => {
    tmpDir = makeTempDir()
    store = new ProjectStore(tmpDir)
    store.ensureDefaultProject()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('creates a project and shows it in listProjects', () => {
    const proj = store.createProject('Research Project')
    expect(proj.name).toBe('Research Project')
    expect(proj.id).toMatch(/^proj-/)
    const list = store.listProjects()
    expect(list.find((p) => p.id === proj.id)).toBeTruthy()
  })

  it('throws on an empty name', () => {
    expect(() => store.createProject('   ')).toThrow()
  })

  it('multiple creations produce different ids', () => {
    const a = store.createProject('Project A')
    const b = store.createProject('Project B')
    expect(a.id).not.toBe(b.id)
  })
})

describe('renameProject', () => {
  let tmpDir: string
  let store: ProjectStore

  beforeEach(() => {
    tmpDir = makeTempDir()
    store = new ProjectStore(tmpDir)
    store.ensureDefaultProject()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('renames successfully', () => {
    const proj = store.createProject('Old Name')
    store.renameProject(proj.id, 'New Name')
    const list = store.listProjects()
    const found = list.find((p) => p.id === proj.id)
    expect(found?.name).toBe('New Name')
  })

  it('cannot rename the default project', () => {
    expect(() => store.renameProject('default', 'Renamed')).toThrow()
  })

  it('throws on an empty name', () => {
    const proj = store.createProject('Test')
    expect(() => store.renameProject(proj.id, '')).toThrow()
  })
})

describe('deleteProject', () => {
  let tmpDir: string
  let store: ProjectStore

  beforeEach(() => {
    tmpDir = makeTempDir()
    store = new ProjectStore(tmpDir)
    store.ensureDefaultProject()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('deleted project disappears from listProjects', () => {
    const proj = store.createProject('Temp Project')
    store.deleteProject(proj.id)
    const list = store.listProjects()
    expect(list.find((p) => p.id === proj.id)).toBeUndefined()
  })

  it('soft delete: directory is moved into .trash', () => {
    const proj = store.createProject('Soft Delete Test')
    const projDir = join(tmpDir, 'projects', proj.id)
    store.deleteProject(proj.id)
    // The original directory no longer exists
    expect(existsSync(projDir)).toBe(false)
    // The .trash directory exists
    const trashDir = join(tmpDir, 'projects', '.trash')
    expect(existsSync(trashDir)).toBe(true)
  })

  it('files of a deleted project revert to default', () => {
    const proj = store.createProject('Migration Project')
    // Assign the file to that project first
    store.resolveProjectForFile('/test/file.docx') // goes to default
    store.moveFileToProject('/test/file.docx', proj.id)
    store.deleteProject(proj.id)
    // fileMap should point to default
    store.resolveProjectForFile('/test/file.docx')
    // resolveProjectForFile doesn't rewrite existing mappings, so check the index first
    const index = (store as any).readIndex()
    expect(index.fileMap['/test/file.docx']).toBe('default')
  })

  it('cannot delete the default project', () => {
    expect(() => store.deleteProject('default')).toThrow()
  })
})

// ────────────────────────────────────────────────────────────
// 9. P1: moveFileToProject
// ────────────────────────────────────────────────────────────

describe('moveFileToProject', () => {
  let tmpDir: string
  let store: ProjectStore

  beforeEach(() => {
    tmpDir = makeTempDir()
    store = new ProjectStore(tmpDir)
    store.ensureDefaultProject()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('file belongs to the target project after moving', () => {
    const proj = store.createProject('Target Project')
    store.resolveProjectForFile('/docs/a.docx') // assigned to default
    store.moveFileToProject('/docs/a.docx', proj.id)
    const index = (store as any).readIndex()
    expect(index.fileMap['/docs/a.docx']).toBe(proj.id)
    const targetProj = store.getProject(proj.id)
    expect(targetProj?.files).toContain('/docs/a.docx')
  })

  it('original project no longer contains the file after moving', () => {
    const proj = store.createProject('Target Project 2')
    store.resolveProjectForFile('/docs/b.docx')
    store.moveFileToProject('/docs/b.docx', proj.id)
    const defaultProj = store.getProject('default')
    expect(defaultProj?.files).not.toContain('/docs/b.docx')
  })

  it('moves the chat jsonl file when history exists', () => {
    const proj = store.createProject('Target Project 3')
    store.resolveProjectForFile('/docs/c.docx')
    const chatId = ProjectStore.chatIdForFile('/docs/c.docx')
    store.appendChatMessage('default', chatId, { role: 'user', text: 'test message' })
    store.moveFileToProject('/docs/c.docx', proj.id)
    // The new project can read the messages
    const msgs = store.loadChat(proj.id, chatId)
    expect(msgs).toHaveLength(1)
    expect(msgs[0].text).toBe('test message')
    // The old project cannot
    const oldMsgs = store.loadChat('default', chatId)
    expect(oldMsgs).toHaveLength(0)
  })

  it('moving to the same project does not throw', () => {
    store.resolveProjectForFile('/docs/d.docx')
    expect(() => store.moveFileToProject('/docs/d.docx', 'default')).not.toThrow()
  })

  it('throws when the target project does not exist', () => {
    store.resolveProjectForFile('/docs/e.docx')
    expect(() => store.moveFileToProject('/docs/e.docx', 'nonexistent')).toThrow()
  })
})

// ────────────────────────────────────────────────────────────
// 10. P1: listProjectsSummary
// ────────────────────────────────────────────────────────────

describe('listProjectsSummary', () => {
  let tmpDir: string
  let store: ProjectStore

  beforeEach(() => {
    tmpDir = makeTempDir()
    store = new ProjectStore(tmpDir)
    store.ensureDefaultProject()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('default project is flagged isDefault=true', () => {
    const summaries = store.listProjectsSummary()
    const def = summaries.find((s) => s.id === 'default')
    expect(def?.isDefault).toBe(true)
  })

  it('fileCount reflects the number of owned files', () => {
    const docPath = join(tmpDir, 'x.docx')
    const sheetPath = join(tmpDir, 'y.xlsx')
    writeFileSync(docPath, 'doc')
    writeFileSync(sheetPath, 'sheet')
    store.resolveProjectForFile(docPath)
    store.resolveProjectForFile(sheetPath)
    const summaries = store.listProjectsSummary()
    const def = summaries.find((s) => s.id === 'default')
    expect(def?.fileCount).toBe(2)
  })

  it('fileCount and project files exclude stale and duplicate paths', () => {
    const existingPath = join(tmpDir, 'existing.docx')
    const stalePath = join(tmpDir, 'deleted.docx')
    writeFileSync(existingPath, 'doc')
    writeFileSync(stalePath, 'deleted')
    store.resolveProjectForFile(existingPath)
    store.resolveProjectForFile(stalePath)
    rmSync(stalePath)

    const project = store.getProject('default')
    project!.files.push(existingPath)
    writeFileSync(
      join(tmpDir, 'projects', 'default', 'project.json'),
      JSON.stringify(project, null, 2),
      'utf8',
    )

    expect(store.listProjectFiles('default')).toEqual([existingPath])
    const summary = store.listProjectsSummary().find((item) => item.id === 'default')
    expect(summary?.fileCount).toBe(1)
  })

  it('newly created project appears in the summary', () => {
    const proj = store.createProject('Summary Test')
    const summaries = store.listProjectsSummary()
    expect(summaries.find((s) => s.id === proj.id)).toBeTruthy()
  })
})

// ────────────────────────────────────────────────────────────
// 12. Shared seq counter across instances on the same store
// ────────────────────────────────────────────────────────────

describe('shared seq counter (multiple ProjectStore instances, same baseDir)', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = makeTempDir()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('two instances appending to the same chat mint strictly increasing seq with no duplicates', () => {
    const storeA = new ProjectStore(tmpDir)
    const storeB = new ProjectStore(tmpDir)
    storeA.ensureDefaultProject()

    // Interleaved A/B/A: before the shared cache, B scanned the file (max seq 0),
    // then A's warm counter re-minted seq 1 — a duplicate.
    storeA.appendChatMessage('default', 'shared', { role: 'assistant', text: 'm0' })
    storeB.appendChatMessage('default', 'shared', { role: 'assistant', text: 'm1' })
    storeA.appendChatMessage('default', 'shared', { role: 'assistant', text: 'm2' })

    const seqs = storeB.loadChat('default', 'shared').map((m) => m.seq)
    expect(seqs).toEqual([0, 1, 2])
  })
})

// ────────────────────────────────────────────────────────────
// 13. Id validation (path traversal / separators / empty)
// ────────────────────────────────────────────────────────────

describe('id validation', () => {
  let tmpDir: string
  let store: ProjectStore

  beforeEach(() => {
    tmpDir = makeTempDir()
    store = new ProjectStore(tmpDir)
    store.ensureDefaultProject()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('rejects traversal ids (".." components, separators, empty) with a clear error', () => {
    expect(() => store.loadChat('../evil', 'c1')).toThrow(/Invalid projectId/)
    expect(() => store.loadChat('default', '../index')).toThrow(/Invalid chatId/)
    expect(() => store.loadChat('a/b', 'c1')).toThrow(/Invalid projectId/)
    expect(() => store.loadChat('C:\\evil', 'c1')).toThrow(/Invalid projectId/)
    expect(() => store.loadChat('default', '')).toThrow(/Invalid chatId/)
    expect(() => store.loadChat('..', 'c1')).toThrow(/Invalid projectId/)
  })

  it('rejecting a chatId never writes outside baseDir', () => {
    expect(() => store.loadChat('default', '../evil')).toThrow()
    expect(existsSync(join(tmpDir, 'evil'))).toBe(false)
    expect(existsSync(join(tmpDir, 'evil.jsonl'))).toBe(false)
  })

  it('valid ids still pass (default, generated, unsaved- prefixed)', () => {
    expect(() => store.loadChat('default', 'unsaved-123')).not.toThrow()
    const proj = store.createProject('Valid Id Check')
    expect(() => store.getProject(proj.id)).not.toThrow()
  })
})

function mkdirSyncHelper(p: string): void {
  try {
    _mkdirSync(p, { recursive: true })
  } catch {
    /* ignore */
  }
}

// ────────────────────────────────────────────────────────────
// 12. Terminal status + durable conversation boundary (R1/R2/R3)
// ────────────────────────────────────────────────────────────

describe('terminal status and conversation boundary', () => {
  let tmpDir: string
  let store: ProjectStore

  beforeEach(() => {
    tmpDir = makeTempDir()
    store = new ProjectStore(tmpDir)
    store.ensureDefaultProject()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('persists a stopped assistant turn', () => {
    store.appendChatMessage('default', 'chat-stopped', { role: 'user', text: 'edit page 1' })
    store.appendChatMessage('default', 'chat-stopped', {
      role: 'assistant',
      text: 'Stopped',
      status: 'stopped',
      tools: [{ name: 'edit_text_block', summary: 'Edited page 1', mutated: true }],
    })
    const messages = store.loadChat('default', 'chat-stopped')
    expect(messages[1]!.status).toBe('stopped')
    // completed action survives with the record so a reload can show what happened
    expect(messages[1]!.tools?.[0]).toMatchObject({ name: 'edit_text_block', mutated: true })
  })

  it('keeps unknown status values out of the transcript', () => {
    store.appendChatMessage('default', 'chat-bad', {
      role: 'assistant',
      text: 'x',
      // SAFETY: an old/corrupt writer may hand over any string
      status: 'weird' as 'stopped',
    })
    expect(store.loadChat('default', 'chat-bad')[0]!.status).toBeUndefined()
  })

  it('reads a legacy record without status exactly as before', () => {
    const chatsDir = join(tmpDir, 'projects', 'default', 'chats')
    mkdirSync(chatsDir, { recursive: true })
    writeFileSync(
      join(chatsDir, 'legacy.jsonl'),
      `${JSON.stringify({ seq: 0, ts: '', role: 'user', text: 'q' })}\n${JSON.stringify({ seq: 1, ts: '', role: 'assistant', text: 'a' })}\n`,
      'utf8',
    )
    const messages = store.loadChat('default', 'legacy')
    expect(messages.map((m) => m.status)).toEqual([undefined, undefined])
    expect(messages.map((m) => m.text)).toEqual(['q', 'a'])
  })

  it('records a New-chat boundary after the last message and survives a restart', () => {
    store.appendChatMessage('default', 'chat-cut', { role: 'user', text: 'old question' })
    store.appendChatMessage('default', 'chat-cut', { role: 'assistant', text: 'old answer' })
    const boundary = store.startNewChat('default', 'chat-cut')
    expect(boundary).toBe(2)
    store.appendChatMessage('default', 'chat-cut', { role: 'user', text: 'new question' })

    const restarted = new ProjectStore(tmpDir)
    expect(restarted.chatBoundary('chat-cut')).toBe(2)
    const messages = restarted.loadChat('default', 'chat-cut')
    // Nothing is deleted: the earlier conversation is still on disk
    expect(messages.map((m) => m.text)).toEqual(['old question', 'old answer', 'new question'])
    expect(messages.filter((m) => m.seq >= restarted.chatBoundary('chat-cut'))).toHaveLength(1)
  })

  it('resolveChatForFile reports the boundary of the mapped chat', () => {
    const ids = store.resolveChatForFile('/docs/report.pdf')
    expect(ids.boundarySeq).toBe(0)
    store.appendChatMessage(ids.projectId, ids.chatId, { role: 'user', text: 'q' })
    store.appendChatMessage(ids.projectId, ids.chatId, { role: 'assistant', text: 'a' })
    expect(store.startNewChat(ids.projectId, ids.chatId)).toBe(2)
    expect(store.resolveChatForFile('/docs/report.pdf').boundarySeq).toBe(2)
  })

  it('a boundary without any message still starts at seq 0', () => {
    expect(store.chatBoundary('never-used')).toBe(0)
    expect(store.startNewChat('default', 'never-used')).toBe(0)
  })

  it('rejects a chatId that is not a safe path segment', () => {
    expect(() => store.startNewChat('default', '../evil')).toThrow()
  })
})

describe('parseAppendChatArgs (IPC contract)', () => {
  it('forwards the two known terminal states', () => {
    const parsed = parseAppendChatArgs({
      projectId: 'default',
      chatId: 'c1',
      role: 'assistant',
      text: 'partial',
      status: 'failed',
    })
    expect(parsed?.message.status).toBe('failed')
  })

  it('drops an unknown status instead of throwing or writing it', () => {
    const parsed = parseAppendChatArgs({
      projectId: 'default',
      chatId: 'c1',
      role: 'assistant',
      text: 'x',
      status: 'bogus',
    })
    expect(parsed).not.toBeNull()
    expect(parsed?.message.status).toBeUndefined()
  })

  it('forwards tools (including skipped/mutated) and attachments', () => {
    const parsed = parseAppendChatArgs({
      projectId: 'default',
      chatId: 'c1',
      role: 'assistant',
      text: '',
      tools: [{ name: 't', summary: 's', skipped: true, mutated: false }],
      attachments: [{ name: 'a.png', path: '/tmp/a.png', ext: 'png' }],
    })
    expect(parsed?.message.tools).toEqual([
      { name: 't', summary: 's', skipped: true, mutated: false },
    ])
    expect(parsed?.message.attachments?.[0]?.name).toBe('a.png')
  })

  it('rejects malformed payloads', () => {
    expect(parseAppendChatArgs(null)).toBeNull()
    expect(parseAppendChatArgs({ role: 'user', text: 'x' })).toBeNull()
    expect(
      parseAppendChatArgs({ projectId: 'd', chatId: 'c', role: 'system', text: 'x' }),
    ).toBeNull()
    expect(parseAppendChatArgs({ projectId: 'd', chatId: 'c', role: 'user', text: 2 })).toBeNull()
  })
})

describe('Tahap 4 ProjectStore hardening', () => {
  it('prepends a newline when appending after an unterminated corrupt tail line', () => {
    const tmpDir = makeTempDir()
    try {
      const store = new ProjectStore(tmpDir)
      store.ensureDefaultProject()
      const file = join(tmpDir, 'projects', 'default', 'chats', 'tail-test.jsonl')
      mkdirSync(join(tmpDir, 'projects', 'default', 'chats'), { recursive: true })
      writeFileSync(file, '{"broken":true', 'utf8')
      expect(store.appendChatMessage('default', 'tail-test', { role: 'user', text: 'after' })).toBe(
        true,
      )
      expect(store.loadChat('default', 'tail-test').map((m) => m.text)).toEqual(['after'])
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('returns all messages when loadChat receives a negative or zero limit', () => {
    const tmpDir = makeTempDir()
    try {
      const store = new ProjectStore(tmpDir)
      store.ensureDefaultProject()
      store.appendChatMessage('default', 'lim-test', { role: 'user', text: 'one' })
      store.appendChatMessage('default', 'lim-test', { role: 'assistant', text: 'two' })
      store.appendChatMessage('default', 'lim-test', { role: 'user', text: 'three' })
      expect(store.loadChat('default', 'lim-test', -1).map((m) => m.text)).toEqual([
        'one',
        'two',
        'three',
      ])
      expect(store.loadChat('default', 'lim-test', 0).map((m) => m.text)).toEqual([
        'one',
        'two',
        'three',
      ])
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

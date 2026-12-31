/**
 * project-store core implementation
 *
 * Storage layout (baseDir = userData/projects/):
 *   index.json
 *   <project-id>/
 *     project.json
 *     chats/
 *       <chat-id>.jsonl
 *
 * Design principles:
 * - No Electron dependency; the userData path is injected by the caller
 * - All write failures return false, never throw (append path)
 * - JSONL parsing is line-by-line tolerant: bad lines are skipped, no crash
 * - seq is maintained by the store layer: auto-incremented on each appendChatMessage
 */

import { createHash } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import type {
  ChatMeta,
  ChatMessage,
  ProjectData,
  ProjectIndex,
  ProjectInfo,
  ProjectSummary,
} from './types.js'

// ────────────────────────────────────────────────────────────
// Internal helpers
// ────────────────────────────────────────────────────────────

/** Max stored characters for a single tool input/output field */
const TOOL_FIELD_MAX_CHARS = 16_000

/** Source links recorded per tool call (bounded: a transcript line must stay small) */
const TOOL_LINKS_MAX = 10
const TOOL_LINK_URL_MAX_CHARS = 2048
const TOOL_LINK_TITLE_MAX_CHARS = 200

// Sheets opens unsaved work in this private temp directory; it is not a project file.
const TRANSIENT_SHEETS_DIR_PREFIX = `${join(tmpdir(), 'araoffice-sheets')}${sep}`.toLowerCase()

function nowIso(): string {
  return new Date().toISOString()
}

function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

function readJson<T>(filePath: string): T | null {
  try {
    if (!existsSync(filePath)) return null
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

const RETRYABLE_RENAME_CODES: Record<string, true> = {
  EPERM: true,
  EACCES: true,
  EBUSY: true,
}

/** Sync sleep that yields the CPU. This store's public API is sync, so the main thread
 *  still blocks across a retry window — it just no longer spins.
 *  ponytail: sync fs on the Electron main thread; go async + electron-utils renameWithRetry
 *  if project persists ever measurably jank the UI. */
const sleepBuf = new Int32Array(new SharedArrayBuffer(4))
function sleepSync(ms: number): void {
  Atomics.wait(sleepBuf, 0, 0, ms)
}

/** Atomic text write: stage beside the target, then rename with Windows lock retries. */
function atomicWriteText(filePath: string, content: string): void {
  ensureDir(dirname(filePath))
  const tmpPath = `${filePath}.tmp`
  try {
    writeFileSync(tmpPath, content, 'utf8')
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        renameSync(tmpPath, filePath)
        return
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? ''
        if (!RETRYABLE_RENAME_CODES[code] || attempt === 4) throw err
        sleepSync(25 * 2 ** attempt)
      }
    }
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      /* ignore unlink failure */
    }
    throw err
  }
}

function normalizeFileKey(filePath: string): string {
  const resolved = resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function lookupByPath<T>(map: Record<string, T> | undefined, filePath: string): T | undefined {
  if (!map) return undefined
  if (Object.hasOwn(map, filePath)) return map[filePath]
  if (process.platform !== 'win32') return undefined
  const target = normalizeFileKey(filePath)
  for (const [key, value] of Object.entries(map)) {
    if (normalizeFileKey(key) === target) return value
  }
  return undefined
}

function appendJsonlWithNewlineGuard(filePath: string, lines: string): void {
  let prefix = ''
  if (existsSync(filePath)) {
    try {
      const size = statSync(filePath).size
      if (size > 0) {
        const fd = openSync(filePath, 'r')
        try {
          const tail = Buffer.alloc(1)
          const read = readSync(fd, tail, 0, 1, size - 1)
          if (read === 1 && tail[0] !== 0x0a) prefix = '\n'
        } finally {
          closeSync(fd)
        }
      }
    } catch {
      // Fall back to direct append if the tail byte cannot be inspected
    }
  }
  appendFileSync(filePath, prefix + lines, 'utf8')
}

/** Atomic JSON write using the same rename/retry path as transcript snapshots. */
function writeJson(filePath: string, data: unknown): void {
  atomicWriteText(filePath, JSON.stringify(data, null, 2))
}

/** projectId/chatId must be a single safe path segment: no separators, no traversal, ≤128 chars.
 *  The mandatory leading alnum inherently rejects '.', '..' and any path separator. */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function validateId(kind: 'projectId' | 'chatId', id: string): void {
  if (!ID_PATTERN.test(id)) throw new Error(`Invalid ${kind}: ${JSON.stringify(id)}`)
}

interface StoredChatMessage extends ChatMessage {
  /** Internal provenance makes a Save As history copy idempotent across retries. */
  __copyOrigin?: string
  __copyOperationId?: string
  /** Repeated on copied rows so a failed index write can recover its boundary from the JSONL tail. */
  __copyBoundarySeq?: number
}

function publicChatMessage(message: StoredChatMessage): ChatMessage {
  const visible = { ...message }
  delete visible.__copyOrigin
  delete visible.__copyOperationId
  delete visible.__copyBoundarySeq
  return visible
}

function parseChatMessage(line: string | Buffer): StoredChatMessage | null {
  try {
    const message = JSON.parse(
      typeof line === 'string' ? line : line.toString('utf8'),
    ) as StoredChatMessage
    if (
      typeof message.seq === 'number' &&
      typeof message.role === 'string' &&
      typeof message.text === 'string'
    ) {
      return message
    }
  } catch {
    // Skip malformed records, as the previous full-file reader did.
  }
  return null
}

function readAllChatMessages(filePath: string): StoredChatMessage[] {
  const messages: StoredChatMessage[] = []
  for (const line of readFileSync(filePath, 'utf8').split('\n')) {
    const message = parseChatMessage(line)
    if (message) messages.push(message)
  }
  return messages
}

function readExactlySync(fd: number, buffer: Buffer, position: number): void {
  for (let offset = 0; offset < buffer.length;) {
    const bytesRead = readSync(fd, buffer, offset, buffer.length - offset, position + offset)
    if (bytesRead === 0) throw new Error('Unexpected end of chat history')
    offset += bytesRead
  }
}

// shortcut: finite reads trust append order matches seq order; scan all records if writers reorder JSONL.
function readChatTail(filePath: string, limit: number): StoredChatMessage[] {
  const fd = openSync(filePath, 'r')
  try {
    let position = fstatSync(fd).size
    let partial: Buffer[] = []
    const messages: ChatMessage[] = []
    const concatInFileOrder = (first: Buffer | null) => {
      const fragments = first ? [first] : []
      for (let i = partial.length - 1; i >= 0; i--) {
        const fragment = partial[i]
        if (fragment) fragments.push(fragment)
      }
      return Buffer.concat(fragments)
    }
    while (position > 0 && messages.length < limit) {
      const chunkLength = Math.min(8_192, position)
      position -= chunkLength
      const chunk = Buffer.allocUnsafe(chunkLength)
      readExactlySync(fd, chunk, position)
      let end = chunk.length
      for (let i = chunk.length - 1; i >= 0 && messages.length < limit; i--) {
        if (chunk[i] !== 0x0a) continue
        const message = parseChatMessage(concatInFileOrder(chunk.subarray(i + 1, end)))
        if (message) messages.push(message)
        partial = []
        end = i
      }
      if (end > 0 && messages.length < limit) partial.push(chunk.subarray(0, end))
    }
    if (position === 0 && messages.length < limit && partial.length) {
      const message = parseChatMessage(concatInFileOrder(null))
      if (message) messages.push(message)
    }
    return messages
  } finally {
    closeSync(fd)
  }
}

/**
 * baseDir:projectId:chatId → current max seq. Module-level on purpose: several ProjectStore
 * instances are constructed over the same on-disk store in one Electron process, and per-instance
 * counters would mint duplicate seq values for the same chat.
 */
const seqCounters = new Map<string, number>()

// ────────────────────────────────────────────────────────────
// ProjectStore class
// ────────────────────────────────────────────────────────────
export class ProjectStore {
  private baseDir: string

  constructor(userDataPath: string) {
    this.baseDir = join(userDataPath, 'projects')
  }

  // ── Path helpers ──────────────────────────────────────────

  private indexPath(): string {
    return join(this.baseDir, 'index.json')
  }

  private projectDir(projectId: string): string {
    validateId('projectId', projectId)
    return join(this.baseDir, projectId)
  }

  private projectJsonPath(projectId: string): string {
    return join(this.projectDir(projectId), 'project.json')
  }

  private chatsDir(projectId: string): string {
    return join(this.projectDir(projectId), 'chats')
  }

  private chatPath(projectId: string, chatId: string): string {
    validateId('chatId', chatId)
    return join(this.chatsDir(projectId), `${chatId}.jsonl`)
  }

  // ── seq counters (in-memory cache, initialized from the JSONL tail on first append) ──

  /** baseDir:projectId:chatId → current max seq (shared across instances; see module-level seqCounters) */
  private seqKey(projectId: string, chatId: string): string {
    return `${this.baseDir}:${projectId}:${chatId}`
  }

  private nextSeq(projectId: string, chatId: string): number {
    const key = this.seqKey(projectId, chatId)
    const cur = seqCounters.get(key)
    if (cur !== undefined) {
      const next = cur + 1
      seqCounters.set(key, next)
      return next
    }
    // Appends are seq-ordered, so the last valid record has the current maximum.
    const existing = this.loadChat(projectId, chatId, 1)
    const next = (existing.at(-1)?.seq ?? -1) + 1
    seqCounters.set(key, next)
    return next
  }

  // ── Index read/write ──────────────────────────────────────

  /**
   * Reads index.json.
   *
   * - no index yet → empty (fresh profile; ENOENT may initialize);
   * - corrupt JSON → empty for display-only reads, but **throws** with `strict`.
   *   The bytes are not an empty index: they still hold path→chat mappings and
   *   New-chat boundaries, so reading them as empty both reports "no boundary"
   *   (the earlier conversation would re-enter the model) and lets the next
   *   read-modify-write erase everything in the file;
   * - unreadable (Windows lock, permissions) → empty for display-only reads, but
   *   **throws** with `strict`.
   *
   * Callers that decide what is the active conversation, or that write the index
   * back, pass `strict` and surface the rejection as a retryable error.
   */
  private readIndex(strict = false): ProjectIndex {
    const empty = (): ProjectIndex => ({ projects: [], fileMap: {} })
    if (!existsSync(this.indexPath())) return empty()
    let text: string
    try {
      text = readFileSync(this.indexPath(), 'utf8')
    } catch (err) {
      // Removed between the check and the open: still a first run
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return empty()
      if (strict) throw err
      return empty()
    }
    try {
      return JSON.parse(text) as ProjectIndex
    } catch {
      if (!strict) return empty()
      throw new Error('project index is not valid JSON; the file was left untouched')
    }
  }

  private writeIndex(index: ProjectIndex): void {
    ensureDir(this.baseDir)
    writeJson(this.indexPath(), index)
  }

  // ── Project read/write ────────────────────────────────────

  private readProject(projectId: string): ProjectData | null {
    return readJson<ProjectData>(this.projectJsonPath(projectId))
  }

  private writeProject(data: ProjectData): void {
    writeJson(this.projectJsonPath(data.id), data)
  }

  // ────────────────────────────────────────────────────────────
  // Public API
  // ────────────────────────────────────────────────────────────

  /**
   * Ensures the default project exists (id: "default", name: the Chinese "default project" label).
   * Idempotent: returns directly if it already exists.
   */
  ensureDefaultProject(): ProjectData {
    const existing = this.readProject('default')
    if (existing) return existing

    const index = this.readIndex(true)
    const now = nowIso()
    const data: ProjectData = {
      id: 'default',
      name: 'Default Project',
      createdAt: now,
      updatedAt: now,
      files: [],
    }
    ensureDir(this.projectDir('default'))
    this.writeProject(data)

    if (!index.projects.find((p) => p.id === 'default')) {
      index.projects.unshift({ id: data.id, name: data.name, createdAt: now, updatedAt: now })
      this.writeIndex(index)
    }
    return data
  }

  /**
   * Looks up the projectId by absolute file path.
   * If not found, assign to default and register in fileMap.
   */
  resolveProjectForFile(filePath: string): string {
    this.ensureDefaultProject()
    // strict: registering the path must not rewrite an index we could not read
    const index = this.readIndex(true)
    const existing = index.fileMap[filePath]
    if (existing) return existing

    // Assign to default
    index.fileMap[filePath] = 'default'
    this.writeIndex(index)

    // Update the files list in project.json
    const proj = this.readProject('default')
    if (proj && !proj.files.includes(filePath)) {
      proj.files.push(filePath)
      proj.updatedAt = nowIso()
      this.writeProject(proj)
    }
    return 'default'
  }

  /**
   * Derives a chatId from a file path (first 16 hex chars of sha256).
   * Unsaved files use an externally provided temp id (e.g. "unsaved-<timestamp>").
   * Only a fallback derivation for old data without a mapping; new code uses
   * resolveChatForFile (stable mapping).
   */
  static chatIdForFile(filePath: string): string {
    return createHash('sha256').update(filePath).digest('hex').slice(0, 16)
  }

  /** Gets the chatId from the mapping; falls back to the path hash without registering. */
  chatIdForPath(filePath: string): string {
    const index = this.readIndex()
    return lookupByPath(index.chatIdByPath, filePath) ?? ProjectStore.chatIdForFile(filePath)
  }

  /**
   * Resolves { projectId, chatId } by file path (the core of the resolveChat IPC).
   * The chatId is registered into chatIdByPath on first resolve; from then on,
   * renaming/moving the file only changes the mapping key — the chatId stays
   * stable and history always follows the file.
   * boundarySeq is the start of the active conversation (0 when none was ever cut).
   */
  resolveChatForFile(filePath: string): {
    projectId: string
    chatId: string
    boundarySeq: number
  } {
    const projectId = this.resolveProjectForFile(filePath)
    const index = this.readIndex(true)
    const mapped = lookupByPath(index.chatIdByPath, filePath)
    if (mapped) {
      const boundarySeq = this.boundaryFromIndex(index, projectId, mapped)
      if (boundarySeq > (index.chatBoundaryByChatId?.[mapped] ?? 0)) {
        index.chatBoundaryByChatId = {
          ...(index.chatBoundaryByChatId ?? {}),
          [mapped]: boundarySeq,
        }
        this.writeIndex(index)
      }
      return { projectId, chatId: mapped, boundarySeq }
    }
    const chatId = ProjectStore.chatIdForFile(filePath)
    const boundarySeq = this.boundaryFromIndex(index, projectId, chatId)
    index.chatIdByPath = { ...(index.chatIdByPath ?? {}), [filePath]: chatId }
    if (boundarySeq > (index.chatBoundaryByChatId?.[chatId] ?? 0)) {
      index.chatBoundaryByChatId = {
        ...(index.chatBoundaryByChatId ?? {}),
        [chatId]: boundarySeq,
      }
    }
    this.writeIndex(index)
    return { projectId, chatId, boundarySeq }
  }

  /**
   * First seq of the active conversation for this chat (0 = the whole transcript
   * is one conversation). Throws when the index cannot be read: answering 0 there
   * would silently revive a conversation the user already closed with New chat.
   */
  chatBoundary(chatId: string, projectId = 'default'): number {
    return this.boundaryFromIndex(this.readIndex(true), projectId, chatId)
  }

  /** A copied transcript row repairs the boundary if an index write failed after its atomic file write. */
  private boundaryFromIndex(index: ProjectIndex, projectId: string, chatId: string): number {
    const indexed = index.chatBoundaryByChatId?.[chatId] ?? 0
    const path = this.chatPath(projectId, chatId)
    if (!existsSync(path)) return indexed
    const tail = readChatTail(path, 1).at(-1)
    return Math.max(indexed, tail?.__copyBoundarySeq ?? 0)
  }

  /**
   * Marks the start of a new conversation: every message already on disk becomes
   * the earlier conversation, later messages belong to the new one. Nothing is
   * deleted and no transcript is rewritten (the boundary lives in index.json).
   */
  startNewChat(projectId: string, chatId: string): number {
    validateId('projectId', projectId)
    validateId('chatId', chatId)
    const boundarySeq = this.maxSeq(projectId, chatId) + 1
    const index = this.readIndex(true)
    index.chatBoundaryByChatId = {
      ...(index.chatBoundaryByChatId ?? {}),
      [chatId]: boundarySeq,
    }
    this.writeIndex(index)
    return boundarySeq
  }

  /** Current highest seq in the chat (in-memory counter first, else the JSONL tail). */
  private maxSeq(projectId: string, chatId: string): number {
    const cur = seqCounters.get(this.seqKey(projectId, chatId))
    if (cur !== undefined) return cur
    return this.loadChat(projectId, chatId, 1).at(-1)?.seq ?? -1
  }

  /**
   * Called after a file is renamed/moved on disk: the keys in fileMap,
   * project.files and chatIdByPath are updated accordingly, while the chatId
   * stays the same (history needs no relocation).
   */
  fileRenamed(oldPath: string, newPath: string): void {
    if (oldPath === newPath) return
    // strict: re-keying a file must not erase the mappings/boundaries it cannot read
    const index = this.readIndex(true)
    const pid = index.fileMap[oldPath]
    if (pid !== undefined) {
      delete index.fileMap[oldPath]
      index.fileMap[newPath] = pid
      const proj = this.readProject(pid)
      if (proj) {
        proj.files = proj.files.map((f) => (f === oldPath ? newPath : f))
        proj.updatedAt = nowIso()
        this.writeProject(proj)
      }
    }
    // Old data without a mapping: the chatId was derived from the old path hash; register the mapping under that hash on rename so history keeps up
    const chatId = index.chatIdByPath?.[oldPath] ?? ProjectStore.chatIdForFile(oldPath)
    if (index.chatIdByPath?.[oldPath] !== undefined) delete index.chatIdByPath[oldPath]
    index.chatIdByPath = { ...(index.chatIdByPath ?? {}), [newPath]: chatId }
    this.writeIndex(index)
  }

  /**
   * Buffer for the opening messages of a chat that has no file yet: the file
   * is not created until the first assistant reply arrives, so aborted or
   * failed requests never leave behind an empty record with a lone user
   * message.
   */
  private readonly pendingFirstWrite = new Map<string, ChatMessage[]>()

  /** Flushes buffered opening messages to disk (materialized before rebind: once the file is saved, the opening messages should be kept). */
  private flushPending(projectId: string, chatId: string): boolean {
    const key = this.seqKey(projectId, chatId)
    const buf = this.pendingFirstWrite.get(key)
    if (!buf || buf.length === 0) return true
    try {
      ensureDir(this.chatsDir(projectId))
      const lines = buf.map((r) => JSON.stringify(r) + '\n').join('')
      appendFileSync(this.chatPath(projectId, chatId), lines, 'utf8')
      this.pendingFirstWrite.delete(key)
      return true
    } catch (err) {
      console.warn('[project-store] flushPending failed:', err)
      return false
    }
  }

  /**
   * Appends one message to the JSONL. Returns true when the message was
   * persisted or intentionally buffered; false when persistence failed.
   * seq is auto-assigned by the store layer (monotonically increasing).
   * When the record file doesn't exist yet, non-assistant messages are buffered;
   * the file is created and flushed only when the first assistant message arrives.
   */
  appendChatMessage(
    projectId: string,
    chatId: string,
    msg: Omit<ChatMessage, 'seq' | 'ts'> & { ts?: string },
  ): boolean {
    try {
      const seq = this.nextSeq(projectId, chatId)
      const ts = msg.ts ?? nowIso()
      const record: ChatMessage = { seq, ts, role: msg.role, text: msg.text }
      if (msg.fileRef !== undefined) record.fileRef = msg.fileRef
      // Only the two known terminal states are ever written (legacy records have none)
      if (msg.status === 'stopped' || msg.status === 'failed') record.status = msg.status
      if (msg.tools && msg.tools.length > 0) {
        // Truncate tool inputs/outputs so one JSONL line can't blow up on a huge payload
        record.tools = msg.tools.map((t) => ({
          ...t,
          ...(t.input !== undefined ? { input: t.input.slice(0, TOOL_FIELD_MAX_CHARS) } : {}),
          ...(t.output !== undefined ? { output: t.output.slice(0, TOOL_FIELD_MAX_CHARS) } : {}),
          ...(t.links && t.links.length > 0
            ? {
                links: t.links
                  .filter((link) => link && typeof link.url === 'string' && link.url !== '')
                  .slice(0, TOOL_LINKS_MAX)
                  .map((link) => ({
                    url: link.url.slice(0, TOOL_LINK_URL_MAX_CHARS),
                    ...(typeof link.title === 'string' && link.title
                      ? { title: link.title.slice(0, TOOL_LINK_TITLE_MAX_CHARS) }
                      : {}),
                  })),
              }
            : {}),
        }))
      }
      if (msg.attachments !== undefined) record.attachments = msg.attachments

      const key = this.seqKey(projectId, chatId)
      if (msg.role !== 'assistant' && !existsSync(this.chatPath(projectId, chatId))) {
        const buf = this.pendingFirstWrite.get(key) ?? []
        buf.push(record)
        this.pendingFirstWrite.set(key, buf)
        return true
      }
      ensureDir(this.chatsDir(projectId))
      const buf = this.pendingFirstWrite.get(key) ?? []
      const lines = [...buf, record].map((r) => JSON.stringify(r) + '\n').join('')
      appendJsonlWithNewlineGuard(this.chatPath(projectId, chatId), lines)
      this.pendingFirstWrite.delete(key)
      return true
    } catch (err) {
      console.warn('[project-store] appendChatMessage failed:', err)
      return false
    }
  }

  /**
   * Reads the most recent `limit` messages (in ascending seq order).
   * A bad JSONL line is skipped without crashing.
   * A missing file is an empty conversation (ENOENT, including a file removed
   * between the check and the open); any other read failure (permissions, a
   * Windows lock, I/O) is thrown so the caller can say the conversation could
   * not be loaded. Returning the buffered rows alone would read as "empty" and
   * silently lose the transcript.
   */
  loadChat(projectId: string, chatId: string, limit = 200): ChatMessage[] {
    const pending = this.pendingFirstWrite.get(this.seqKey(projectId, chatId)) ?? []
    const filePath = this.chatPath(projectId, chatId)
    const messages: StoredChatMessage[] = [...pending]
    try {
      if (existsSync(filePath)) {
        if (Number.isInteger(limit) && limit > 0) {
          for (const message of readChatTail(filePath, limit)) messages.push(message)
        } else {
          for (const message of readAllChatMessages(filePath)) messages.push(message)
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    // Sort by seq and take the most recent `limit` entries; copy-retry metadata is store-private.
    messages.sort((a, b) => a.seq - b.seq)
    const sliced = Number.isInteger(limit) && limit > 0 ? messages.slice(-limit) : messages
    return sliced.map(publicChatMessage)
  }

  /**
   * Lists metadata of all chats in a project.
   */
  listChats(projectId: string): ChatMeta[] {
    const dir = this.chatsDir(projectId)
    if (!existsSync(dir)) return []
    try {
      const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
      return files.map((f) => {
        const chatId = f.replace(/\.jsonl$/, '')
        const fullPath = join(dir, f)
        let updatedAt = nowIso()
        let approxCount = 0
        try {
          const st = statSync(fullPath)
          updatedAt = st.mtime.toISOString()
          // Estimate: assume an average of 120 bytes per line
          approxCount = Math.round(st.size / 120)
        } catch {
          // use defaults if stat fails
        }
        return { chatId, updatedAt, approxCount }
      })
    } catch {
      return []
    }
  }

  /**
   * Moves chats/<fromId>.jsonl to chats/<toId>.jsonl (possibly across projects).
   * If the target exists, don't overwrite: renumber the source messages' seq and
   * append them at the target's end (old conversations of a same-named file are kept).
   *
   * A merge is two conversations in one file, so the boundary is preserved too:
   * everything before the source's active segment (all target messages plus the
   * source's earlier conversation) becomes the earlier conversation, and the
   * source's active segment stays active. Nothing is deleted, and the older
   * merged messages can never re-enter the model context after a reload.
   */
  private renameOrMergeChat(
    fromProjectId: string,
    fromId: string,
    toProjectId: string,
    toId: string,
  ): void {
    if (fromProjectId === toProjectId && fromId === toId) return
    // The source may still have buffered opening messages: materialize them first (once the file is saved, they should be kept).
    if (!this.flushPending(fromProjectId, fromId)) {
      throw new Error('source chat history could not be flushed')
    }
    const oldPath = this.chatPath(fromProjectId, fromId)
    const newPath = this.chatPath(toProjectId, toId)
    const sourceBoundary = this.readIndex(true).chatBoundaryByChatId?.[fromId]
    /** absolute seq where the source's active conversation starts after renumbering */
    let mergedActiveStartSeq: number | undefined
    let mergedMaxSeq: number | undefined
    let didMove = false
    try {
      if (existsSync(oldPath)) {
        ensureDir(dirname(newPath))
        // The target may only have buffered opening rows (no file yet): flush them
        // first so the merge decision sees them. Otherwise the rename below would
        // overwrite that history and re-use its seq numbers.
        if (!this.flushPending(toProjectId, toId)) {
          throw new Error('destination chat history could not be flushed')
        }
        if (!existsSync(newPath)) {
          renameSync(oldPath, newPath)
          didMove = true
        } else {
          const existing = readChatTail(newPath, 1)
          existing.sort((a, b) => a.seq - b.seq)
          let seq = (existing.at(-1)?.seq ?? -1) + 1
          const sourceStartSeq = seq
          const moved = readAllChatMessages(oldPath).sort((a, b) => a.seq - b.seq)
          // Map the source boundary through the renumbering: the first moved row at
          // or after it becomes the start of the merged active conversation. No
          // source boundary (or boundary 0) keeps the whole source active.
          const activeIndex =
            sourceBoundary && sourceBoundary > 0
              ? moved.findIndex((message) => message.seq >= sourceBoundary)
              : 0
          mergedActiveStartSeq = sourceStartSeq + (activeIndex < 0 ? moved.length : activeIndex)
          const lines = moved.map((m) => JSON.stringify({ ...m, seq: seq++ }) + '\n').join('')
          if (lines) appendJsonlWithNewlineGuard(newPath, lines)
          unlinkSync(oldPath)
          mergedMaxSeq = seq - 1
          didMove = true
        }
      }
    } catch (err) {
      console.warn('[project-store] rebindChat rename failed:', err)
      seqCounters.delete(this.seqKey(toProjectId, toId))
      throw err
    }
    if (!didMove) return

    // Migrate the seq counter (when merged, the renumbered max seq wins)
    const oldKey = this.seqKey(fromProjectId, fromId)
    const curSeq = seqCounters.get(oldKey)
    seqCounters.delete(oldKey)
    seqCounters.delete(this.seqKey(toProjectId, toId))
    const next = mergedMaxSeq ?? curSeq
    if (next !== undefined) {
      seqCounters.set(this.seqKey(toProjectId, toId), next)
    }

    // Rename: the source boundary moves with the transcript unless the target
    // already has its own. Merge: the merged threshold is the source's active
    // start (see above), so the target keeps its own read-only earlier block.
    const index = this.readIndex(true)
    const boundaries = index.chatBoundaryByChatId ?? {}
    const hadSourceBoundary = sourceBoundary !== undefined
    if (mergedActiveStartSeq !== undefined) {
      boundaries[toId] = mergedActiveStartSeq
    } else if (hadSourceBoundary && boundaries[toId] === undefined) {
      boundaries[toId] = sourceBoundary
    }
    if (fromId !== toId) delete boundaries[fromId]
    if (mergedActiveStartSeq !== undefined || (hadSourceBoundary && fromId !== toId)) {
      index.chatBoundaryByChatId = boundaries
      this.writeIndex(index)
    }
  }

  /**
   * Renames the JSONL file (called after an unsaved file is first written to disk):
   * chats/<tempId>.jsonl → chats/<newChatId>.jsonl (if the target exists, merge by continuing seq).
   */
  rebindChat(projectId: string, tempId: string, newChatId: string): void {
    this.renameOrMergeChat(projectId, tempId, projectId, newChatId)
  }

  /**
   * After an unsaved session first gets a real file path: register in fileMap,
   * compute the chatId from the path, and move the temp JSONL into the target project.
   * Returns the new { projectId, chatId, boundarySeq } for the renderer to update its references.
   */
  rebindChatToFile(
    tempProjectId: string,
    tempChatId: string,
    filePath: string,
  ): { projectId: string; chatId: string; boundarySeq: number } {
    const { projectId, chatId } = this.resolveChatForFile(filePath)
    this.renameOrMergeChat(tempProjectId, tempChatId, projectId, chatId)
    return { projectId, chatId, boundarySeq: this.chatBoundary(chatId, projectId) }
  }

  /**
   * Save As copy: append only the source's active conversation to the destination,
   * leaving both files' identities and transcripts in place. Copy markers make a
   * retry safe if the JSONL replacement succeeds but updating index.json fails.
   */
  copyChatToFile(
    sourceProjectId: string,
    sourceChatId: string,
    filePath: string,
    operationId: string,
  ): { projectId: string; chatId: string; boundarySeq: number } {
    validateId('projectId', sourceProjectId)
    validateId('chatId', sourceChatId)
    validateId('chatId', operationId)
    const target = this.resolveChatForFile(filePath)
    if (sourceProjectId === target.projectId && sourceChatId === target.chatId) return target

    if (!this.flushPending(sourceProjectId, sourceChatId)) {
      throw new Error('source chat history could not be flushed')
    }
    if (!this.flushPending(target.projectId, target.chatId)) {
      throw new Error('destination chat history could not be flushed')
    }
    const source = this.readStoredChat(sourceProjectId, sourceChatId)
    const destination = this.readStoredChat(target.projectId, target.chatId)
    const copiedOperationRows = destination.filter(
      (message) => message.__copyOperationId === operationId,
    )
    if (copiedOperationRows.length > 0) {
      const operationBoundary = Math.min(
        ...copiedOperationRows.map((message) => message.__copyBoundarySeq ?? message.seq),
      )
      const boundarySeq = Math.max(target.boundarySeq, operationBoundary)
      const index = this.readIndex(true)
      index.chatBoundaryByChatId = {
        ...(index.chatBoundaryByChatId ?? {}),
        [target.chatId]: boundarySeq,
      }
      this.writeIndex(index)
      return { ...target, boundarySeq }
    }

    const sourceBoundary = this.chatBoundary(sourceChatId, sourceProjectId)
    const sourceActive = source.filter((message) => message.seq >= sourceBoundary)
    const copiedOrigins = new Set(destination.map((message) => message.__copyOrigin))
    const messagesToCopy = sourceActive.filter(
      (message) => !copiedOrigins.has(JSON.stringify([sourceProjectId, sourceChatId, message.seq])),
    )
    if (messagesToCopy.length === 0) {
      // Saving an empty New-chat session still closes the destination's previous
      // conversation, without copying the source's historic messages into it.
      if (sourceActive.length > 0) return target
      const boundarySeq = Math.max(-1, ...destination.map((message) => message.seq)) + 1
      if (destination.length > 0) {
        const destinationPath = this.chatPath(target.projectId, target.chatId)
        const lines = readFileSync(destinationPath, 'utf8').split('\n')
        for (let i = lines.length - 1; i >= 0; i--) {
          const row = parseChatMessage(lines[i] ?? '')
          if (!row || row.seq !== destination.at(-1)?.seq) continue
          lines[i] = JSON.stringify({
            ...row,
            __copyOperationId: operationId,
            __copyBoundarySeq: boundarySeq,
          })
          break
        }
        atomicWriteText(destinationPath, lines.join('\n'))
      }
      const index = this.readIndex(true)
      index.chatBoundaryByChatId = {
        ...(index.chatBoundaryByChatId ?? {}),
        [target.chatId]: boundarySeq,
      }
      this.writeIndex(index)
      return { ...target, boundarySeq }
    }

    let nextSeq = Math.max(-1, ...destination.map((message) => message.seq)) + 1
    const boundarySeq = nextSeq
    const copies = messagesToCopy.map((message) => {
      const copy: StoredChatMessage = {
        ...message,
        seq: nextSeq++,
        __copyOrigin: JSON.stringify([sourceProjectId, sourceChatId, message.seq]),
        __copyOperationId: operationId,
        __copyBoundarySeq: boundarySeq,
      }
      return copy
    })

    const destinationPath = this.chatPath(target.projectId, target.chatId)
    const existingText = existsSync(destinationPath) ? readFileSync(destinationPath, 'utf8') : ''
    const separator = existingText && !existingText.endsWith('\n') ? '\n' : ''
    atomicWriteText(
      destinationPath,
      `${existingText}${separator}${copies.map((message) => `${JSON.stringify(message)}\n`).join('')}`,
    )
    this.pendingFirstWrite.delete(this.seqKey(target.projectId, target.chatId))
    seqCounters.set(this.seqKey(target.projectId, target.chatId), nextSeq - 1)

    const index = this.readIndex(true)
    index.chatBoundaryByChatId = {
      ...(index.chatBoundaryByChatId ?? {}),
      [target.chatId]: boundarySeq,
    }
    this.writeIndex(index)
    return { ...target, boundarySeq }
  }

  /** Read the full transcript including an unflushed opening turn. */
  private readStoredChat(projectId: string, chatId: string): StoredChatMessage[] {
    const messages: StoredChatMessage[] = [
      ...(this.pendingFirstWrite.get(this.seqKey(projectId, chatId)) ?? []),
    ]
    const path = this.chatPath(projectId, chatId)
    try {
      if (existsSync(path)) messages.push(...readAllChatMessages(path))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    return messages.sort((a, b) => a.seq - b.seq)
  }

  /**
   * Gets project info.
   */
  getProject(projectId: string): ProjectData | null {
    return this.readProject(projectId)
  }

  /**
   * Lists all projects.
   */
  listProjects(): ProjectInfo[] {
    return this.readIndex().projects
  }

  // ── P1 extended API ────────────────────────────────────────

  /**
   * Lists all projects (with file count + last active time).
   */
  listProjectsSummary(): ProjectSummary[] {
    this.ensureDefaultProject()
    const index = this.readIndex()
    return index.projects.map((info) => {
      const fileCount = this.listProjectFiles(info.id).length
      // Take the max of project.json updatedAt and all chat mtimes
      let lastActiveAt = info.updatedAt
      const chats = this.listChats(info.id)
      for (const c of chats) {
        if (c.updatedAt > lastActiveAt) lastActiveAt = c.updatedAt
      }
      return {
        ...info,
        fileCount,
        lastActiveAt,
        isDefault: info.id === 'default',
      }
    })
  }

  /**
   * Lists files that currently exist for a project. Stored paths are historical
   * records and may outlive files deleted or moved outside ARAOffice.
   */
  listProjectFiles(projectId: string): string[] {
    const proj = this.readProject(projectId)
    if (!proj) return []
    return [...new Set(proj.files)].filter(
      (filePath) =>
        existsSync(filePath) && !filePath.toLowerCase().startsWith(TRANSIENT_SHEETS_DIR_PREFIX),
    )
  }

  /**
   * Creates a project (name must be non-empty; id is the first 12 hex chars of
   * sha256(name) plus a timestamp suffix to avoid collisions).
   * Returns the newly created ProjectData.
   */
  createProject(name: string): ProjectData {
    const trimmed = name.trim()
    if (!trimmed) throw new Error('Project name cannot be empty')
    const index = this.readIndex(true)
    const now = nowIso()
    // Generate a stable yet unique id
    const hash = createHash('sha256')
      .update(trimmed + now)
      .digest('hex')
      .slice(0, 12)
    const id = `proj-${hash}`
    const data: ProjectData = {
      id,
      name: trimmed,
      createdAt: now,
      updatedAt: now,
      files: [],
    }
    ensureDir(this.projectDir(id))
    this.writeProject(data)
    // Append at the end (default always stays first)
    index.projects.push({ id, name: trimmed, createdAt: now, updatedAt: now })
    this.writeIndex(index)
    return data
  }

  /**
   * Renames a project (the default project cannot be renamed).
   */
  renameProject(id: string, name: string): void {
    if (id === 'default') throw new Error('The default project cannot be renamed')
    const trimmed = name.trim()
    if (!trimmed) throw new Error('Project name cannot be empty')
    const now = nowIso()
    const proj = this.readProject(id)
    if (!proj) throw new Error(`Project does not exist: ${id}`)
    const index = this.readIndex(true)
    proj.name = trimmed
    proj.updatedAt = now
    this.writeProject(proj)
    const entry = index.projects.find((p) => p.id === id)
    if (entry) {
      entry.name = trimmed
      entry.updatedAt = now
    }
    this.writeIndex(index)
  }

  /**
   * Soft-deletes a project:
   * 1. Move the directory into projects/.trash/<id>-<ts>/
   * 2. Reassign all of its files in fileMap back to default
   * 3. Remove the project from index.projects
   * The default project cannot be deleted.
   */
  deleteProject(id: string): void {
    if (id === 'default') throw new Error('The default project cannot be deleted')
    const proj = this.readProject(id)
    if (!proj) throw new Error(`Project does not exist: ${id}`)
    this.ensureDefaultProject()
    const index = this.readIndex(true)

    // 1. Soft-delete the directory
    const src = this.projectDir(id)
    const ts = Date.now()
    const trashDir = join(this.baseDir, '.trash')
    ensureDir(trashDir)
    const dst = join(trashDir, `${id}-${ts}`)
    try {
      if (existsSync(src)) renameSync(src, dst)
    } catch (err) {
      console.warn('[project-store] deleteProject rename to trash failed:', err)
      return
    }

    // 2. Reassign this project's files in fileMap back to default
    const movedFiles: string[] = []
    for (const [filePath, pid] of Object.entries(index.fileMap)) {
      if (pid === id) {
        index.fileMap[filePath] = 'default'
        movedFiles.push(filePath)
      }
    }
    // Update the default project.json
    if (movedFiles.length > 0) {
      const defaultProj = this.readProject('default')
      if (defaultProj) {
        for (const f of movedFiles) {
          if (!defaultProj.files.includes(f)) defaultProj.files.push(f)
        }
        defaultProj.updatedAt = nowIso()
        this.writeProject(defaultProj)
      }
    }

    // 3. Remove the index.projects entry
    index.projects = index.projects.filter((p) => p.id !== id)
    this.writeIndex(index)
  }

  /**
   * Moves a file and its corresponding chat into a target project:
   * 1. Materialize and move the chat's JSONL file
   * 2. Update fileMap and the files lists in both project.json files
   */
  moveFileToProject(filePath: string, targetProjectId: string): void {
    this.ensureDefaultProject()
    const index = this.readIndex(true)
    const fromProjectId = index.fileMap[filePath] ?? 'default'

    if (fromProjectId === targetProjectId) return // nothing to move

    // The target project must exist
    const targetProj = this.readProject(targetProjectId)
    if (!targetProj) throw new Error(`Target project does not exist: ${targetProjectId}`)

    // 1. Materialize and move the corresponding chat before changing metadata.
    const chatId = this.chatIdForPath(filePath)
    if (!this.flushPending(fromProjectId, chatId)) return
    const srcChatPath = this.chatPath(fromProjectId, chatId)
    const dstChatPath = this.chatPath(targetProjectId, chatId)
    try {
      if (existsSync(srcChatPath)) {
        ensureDir(this.chatsDir(targetProjectId))
        renameSync(srcChatPath, dstChatPath)
      }
    } catch (err) {
      console.warn('[project-store] moveFileToProject chat rename failed:', err)
      return
    }

    // 2. Update fileMap
    index.fileMap[filePath] = targetProjectId
    this.writeIndex(index)

    // 3. Update fromProject.files
    const fromProj = this.readProject(fromProjectId)
    if (fromProj) {
      fromProj.files = fromProj.files.filter((f) => f !== filePath)
      fromProj.updatedAt = nowIso()
      this.writeProject(fromProj)
    }

    // 4. Update targetProject.files
    if (!targetProj.files.includes(filePath)) targetProj.files.push(filePath)
    targetProj.updatedAt = nowIso()
    this.writeProject(targetProj)

    // 5. Migrate the seq counter cache after the chat move succeeds.
    const oldKey = this.seqKey(fromProjectId, chatId)
    const newKey = this.seqKey(targetProjectId, chatId)
    const cur = seqCounters.get(oldKey)
    seqCounters.delete(oldKey)
    if (cur !== undefined) seqCounters.set(newKey, cur)
  }
}
